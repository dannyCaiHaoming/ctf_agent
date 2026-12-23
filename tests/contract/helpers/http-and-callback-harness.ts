import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  CallbackManager,
  LocalPassiveCallbackBackend,
  type CallbackBackend,
  type CallbackListenGate,
  type HttpStaticResponse
} from '../../../apps/launcher/src/callback-tools.js';
import { type ControlService, type ControlOptions, type RunBudget } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import type { TempCleanup } from './temp-cleanup.js';
import { buildControlService } from './control-service-harness.js';

/**
 * Shared plumbing for the Callback / HTTP / Reachability contract tests (V17 §4). Every resource is created per test
 * case and registered on the caller's `TempCleanup`, which closes it in reverse order and keeps going past failures.
 * Nothing here asserts, swallows a refusal or supplies a default outcome: listeners, backends and ControlService
 * fixtures only reproduce the hand-written scaffolding the tests used before, and every check stays in the tests.
 * Listeners bind 127.0.0.1 unless a test names another host explicitly (the http-lifecycle dual-stack regression).
 */

export type Handler = (req: IncomingMessage, res: ServerResponse) => void;
type AnyServer = HttpServer | NetServer;

/** `tempDir` with symlinks resolved (several tests compare host paths against realpath-normalized ones). */
export const realTempDir = (temp: TempCleanup, prefix: string): string => realpathSync(temp.tempDir(prefix));

/**
 * Listens on `host:port` (default 127.0.0.1, ephemeral) and registers a cleanup that destroys every accepted socket
 * and awaits the close. Listen errors reject.
 */
export async function listenOn(temp: TempCleanup, server: AnyServer, options: { host?: string; port?: number } = {}): Promise<number> {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  temp.register(() => new Promise<void>(resolve => {
    for (const socket of sockets) socket.destroy();
    if (!server.listening) { resolve(); return; }
    server.close(() => resolve());
  }));
  return (server.address() as AddressInfo).port;
}

/** Plain HTTP listener on 127.0.0.1. */
export async function listenHttp(temp: TempCleanup, handler: Handler): Promise<{ server: HttpServer; port: number; origin: string }> {
  const server = createHttpServer(handler);
  const port = await listenOn(temp, server);
  return { server, port, origin: `http://127.0.0.1:${port}` };
}

/** HTTPS listener on 127.0.0.1 with the given self-signed material. */
export async function listenHttps(temp: TempCleanup, tls: TlsMaterial, handler: Handler): Promise<{ server: HttpServer; port: number; origin: string }> {
  const server = createHttpsServer(tls, handler);
  const port = await listenOn(temp, server);
  return { server, port, origin: `https://127.0.0.1:${port}` };
}

/** Closes a listener now (to turn its port into a refused one) and waits for the close. */
export const shutdown = (server: HttpServer) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

/** A port that was free a moment ago: listened on and closed again before returning. */
export const freePort = () => new Promise<number>(resolve => {
  const server = createNetServer();
  server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as AddressInfo).port;
    server.close(() => resolve(port));
  });
});

/** Resolves true when a TCP connect to 127.0.0.1:port is refused, false when it connects. */
export const portRefused = (port: number) => new Promise<boolean>(resolve => {
  const socket = connect({ host: '127.0.0.1', port });
  socket.once('connect', () => { socket.destroy(); resolve(false); });
  socket.once('error', () => resolve(true));
});

/** Opens a TCP client to 127.0.0.1:port and registers its destruction. Errors after connect are ignored. */
export async function openTcp(temp: TempCleanup, port: number, allowHalfOpen = false): Promise<Socket> {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen });
  temp.register(() => new Promise<void>(resolve => {
    if (socket.destroyed) { resolve(); return; }
    socket.once('close', () => resolve());
    socket.destroy();
  }));
  socket.on('error', () => {});
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  return socket;
}

export async function fetchBytes(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
}

export const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64');

// ---------------------------------------------------------------- TLS material

export interface TlsMaterial { key: string; cert: string }
export const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

/** Writes a one-day self-signed certificate for CN 127.0.0.1 into `dir` and returns it; `altNames` is the SAN list. */
export function selfSignedTls(dir: string, altNames = 'IP:127.0.0.1'): TlsMaterial {
  const key = join(dir, 'tls-key.pem');
  const cert = join(dir, 'tls-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', `subjectAltName=${altNames}`], { stdio: 'ignore' });
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
}

// ---------------------------------------------------------------- callback backends and managers

/** Real loopback passive backend (127.0.0.1 bind and advertise) whose `closeAll` is registered for cleanup. */
export function localCallbackBackend(temp: TempCleanup, listenGate?: CallbackListenGate): LocalPassiveCallbackBackend {
  const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1', ...(listenGate ? { listenGate } : {}) });
  temp.register(async () => { await backend.closeAll(); });
  return backend;
}

/** CallbackManager whose `closeAll` is registered for cleanup; options are passed through unchanged. */
export function trackedCallbackManager(temp: TempCleanup, options: ConstructorParameters<typeof CallbackManager>[0]): CallbackManager {
  const manager = new CallbackManager(options);
  temp.register(async () => { await manager.closeAll(); });
  return manager;
}

/** Records every backend call without opening a listener; `hold` keeps createChannel pending until released. */
export class RecordingCallbackBackend implements CallbackBackend {
  creates: Array<{ protocol: string; httpResponse?: HttpStaticResponse }> = [];
  closed: string[] = [];
  hold?: Promise<void>;
  stats: Record<string, { totalEvents: number; droppedEvents: number; staticServes?: number }> = {};
  constructor(readonly host = '127.0.0.1') {}
  async createChannel(input: { protocol: 'http' | 'tcp'; httpResponse?: HttpStaticResponse }) {
    this.creates.push({ protocol: input.protocol, ...(input.httpResponse ? { httpResponse: input.httpResponse } : {}) });
    const token = `tok-${this.creates.length}`;
    if (this.hold) await this.hold;
    return { token, url: `http://${this.host}:1/${token}`, host: this.host, port: 1 };
  }
  async pollChannel(input: { token: string; cursor: number }) {
    return { events: [], nextCursor: input.cursor, totalEvents: 0, droppedEvents: 0, closed: false };
  }
  async closeChannel(token: string) {
    this.closed.push(token);
    return this.stats[token] ?? { totalEvents: 0, droppedEvents: 0 };
  }
  async closeAll() { return { cleanupUnknown: false, channelStats: this.stats }; }
}

/** Counts createChannel calls of another backend and delegates everything. */
export class CountingCallbackBackend implements CallbackBackend {
  creates = 0;
  constructor(readonly inner: CallbackBackend) {}
  createChannel(input: Parameters<CallbackBackend['createChannel']>[0]) { this.creates++; return this.inner.createChannel(input); }
  pollChannel(input: Parameters<CallbackBackend['pollChannel']>[0]) { return this.inner.pollChannel(input); }
  closeChannel(token: string) { return this.inner.closeChannel(token); }
  closeAll() { return this.inner.closeAll(); }
}

/** Per-session CallbackManager bindings under one fresh temp directory. */
export function callbackBinder(temp: TempCleanup, prefix: string) {
  const dir = realTempDir(temp, prefix);
  return (sessionID: string, challengeId = 'c') => ({ run: 'r', challengeId, sessionID, callbacksDir: join(dir, sessionID) });
}

/** Internal channel token of a CallbackManager channel (white-box: the manager keeps it private). */
export const channelToken = (manager: CallbackManager, channel: string) =>
  (manager as unknown as { channels: Map<string, { token: string }> }).channels.get(channel)!.token;

// ---------------------------------------------------------------- ControlService fixture

type TargetSpec = string | Record<string, unknown>;
export interface ChallengeSpec { id: string; target?: TargetSpec | null; extraTargets?: TargetSpec[]; reachability?: unknown }

/** A URL string becomes `{ protocol: 'http', url, host, port }`; an object is passed through unchanged. */
const toTarget = (target: TargetSpec) => {
  if (typeof target !== 'string') return target;
  const { hostname, port } = new URL(target);
  return { protocol: 'http' as const, url: target, host: hostname, port: Number(port || 80) };
};

export interface ControlFixtureOptions {
  runId: string;
  /** Passed to ControlService as is; no fields are merged in. */
  budget: RunBudget;
  challenges?: ChallengeSpec[];
  /** Writes `materials/statement.md` for every challenge. */
  statement?: boolean;
  /** Creates an ExperienceStore (closed on cleanup) with these redactions; `false` runs without a store. */
  store?: { redactions?: string[] } | false;
  /** Root messages list the registered dispatches as `task` tool parts (needed by foreground dispatches). */
  dispatchTranscript?: boolean;
  expiresInMs?: number;
  redactions?: string[];
  deployment?: unknown;
  callbackBackend?: CallbackBackend;
  callbackToken?: string;
  targetClock?: () => number;
  targetProbe?: ControlOptions['targetProbe'];
  httpMonotonicNow?: () => number;
  createHttpTools?: ControlOptions['createHttpTools'];
  context?: ControlOptions['context'];
  toolMounts?: ControlOptions['toolMounts'];
  /** Only passed to ControlService when set, so its own default stays observable. */
  maxConcurrentSolversPerChallenge?: number;
}

/**
 * ControlService with a scripted session client, bound root and per-case cleanup (`stopAll`, then the store).
 * `dispatch` is the formal background dispatch (assign, task before/after, first chat message), `dispatchSync` the
 * foreground one; `bindDirect` injects a binding without any dispatch and is kept separate on purpose. `exec` runs
 * `tool.before` then `tool.execute`; `execute` sends `tool.execute` alone.
 */
export function createControlFixture(temp: TempCleanup, options: ControlFixtureOptions) {
  const dir = realTempDir(temp, `${options.runId}-`);
  const challenges = (options.challenges ?? [{ id: 'web' }]).map(c => {
    const materialsDir = join(dir, 'workspace', c.id, 'materials');
    mkdirSync(materialsDir, { recursive: true });
    if (options.statement) writeFileSync(join(materialsDir, 'statement.md'), 'synthetic statement');
    return {
      id: c.id, title: c.id, target: c.target ? toTarget(c.target) : null,
      ...(c.extraTargets?.length ? { extraTargets: c.extraTargets.map(toTarget) } : {}),
      reachability: c.reachability ?? null, materials: [], materialsDir
    };
  });
  const workdir = join(dir, 'opencode');
  const skillRoot = join(workdir, 'config', 'opencode', 'skills');
  mkdirSync(skillRoot, { recursive: true });
  const store = options.store === false ? undefined : new ExperienceStore(join(dir, 'experience.sqlite'), options.store?.redactions);
  if (store) temp.register(() => store.close());
  const roles = new Map<string, string>();
  let service!: ControlService;
  const client = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: sessionID === 'root' ? undefined : 'root', agent: roles.get(sessionID) } }),
      children: async () => ({ data: [] }),
      messages: async ({ sessionID }: { sessionID: string }) => ({
        data: options.dispatchTranscript && sessionID === 'root'
          ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: service.audit
              .filter(r => r.op === 'dispatch.register' && r.allow)
              .map(r => {
                const callID = (r.detail as { callID: string }).callID;
                const child = (r.detail as { childID?: string }).childID ?? callID.replace(/^dispatch-/, '');
                return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: child } } };
              }) }]
          : []
      }),
      abort: async () => ({ data: true })
    }
  };
  service = buildControlService({
    runId: options.runId,
    client: client as never,
    budget: options.budget,
    expiresAt: Date.now() + (options.expiresInMs ?? 600_000),
    workdir,
    skillRoot,
    challenges: challenges as never,
    ...(store ? { experienceStore: store } : {}),
    ...(options.redactions ? { redactions: options.redactions } : {}),
    ...(options.deployment !== undefined ? { deployment: options.deployment as never } : {}),
    ...(options.callbackBackend ? { callbackBackend: options.callbackBackend } : {}),
    ...(options.callbackToken !== undefined ? { callbackToken: options.callbackToken } : {}),
    ...(options.targetClock ? { targetClock: options.targetClock } : {}),
    ...(options.targetProbe ? { targetProbe: options.targetProbe } : {}),
    ...(options.httpMonotonicNow ? { httpMonotonicNow: options.httpMonotonicNow } : {}),
    ...(options.createHttpTools ? { createHttpTools: options.createHttpTools } : {}),
    ...(options.context ? { context: options.context } : {}),
    ...(options.toolMounts ? { toolMounts: options.toolMounts } : {}),
    ...(options.maxConcurrentSolversPerChallenge !== undefined ? { maxConcurrentSolversPerChallenge: options.maxConcurrentSolversPerChallenge } : {})
  });
  temp.register(() => service.stopAll('test end'));
  service.bindRoot('root');

  let seq = 0;
  /** Formal background dispatch; returns the `tool.before` reply of the `task` call. */
  const dispatch = async (sessionID: string, role: string, challenge?: string, version?: string) => {
    roles.set(sessionID, role);
    if (challenge) await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role, challenge, ...(version ? { version } : {}) } });
    const before = await service.handle('root', 'tool.before', { tool: 'task', callID: `disp-${sessionID}`, args: { subagent_type: role, background: true } });
    await service.handle('root', 'tool.after', { tool: 'task', callID: `disp-${sessionID}`, metadata: { sessionId: sessionID }, output: 'running' });
    await service.handle(sessionID, 'chat.message', { agent: role });
    return before;
  };
  /** Formal foreground dispatch (no `tool.after`); needs `dispatchTranscript` so the child resolves to its call. */
  const dispatchSync = async (sessionID: string, role: string, challenge?: string, taskArgs: Record<string, unknown> = {}) => {
    roles.set(sessionID, role);
    if (challenge) await service.handle('root', 'tool.execute', { tool: 'challenge.assign', callID: `assign-${++seq}`, args: { role, challenge } });
    await service.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${sessionID}`, args: { subagent_type: role, background: false, ...taskArgs } });
    await service.handle(sessionID, 'chat.message', { agent: role, messageID: `msg-${++seq}` });
  };
  /** Direct binding injection without dispatch (white-box); it grants nothing beyond the given role and challenge. */
  const bindDirect = (sessionID: string, role: string, challengeId?: string) => {
    roles.set(sessionID, role);
    service.bindings.set(sessionID, { sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 600_000,
      state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) } as never);
  };
  const exec = async (sessionID: string, tool: string, args: Record<string, unknown> = {}, extra: { callID?: string; messageID?: string } = {}) => {
    const callID = extra.callID ?? `call-${++seq}`;
    await service.handle(sessionID, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID, args });
    return service.handle(sessionID, 'tool.execute', { tool, callID, ...(extra.messageID ? { messageID: extra.messageID } : {}), args }) as Promise<any>;
  };
  const execute = (sessionID: string, tool: string, args: object = {}, extra: { messageID?: string } = {}) =>
    service.handle(sessionID, 'tool.execute', { tool, args, callID: `c${++seq}`, ...extra }) as Promise<any>;
  return { dir, service, store, roles, dispatch, dispatchSync, bindDirect, exec, execute };
}

// ---------------------------------------------------------------- launch() profiles and scripted OpenCode clients

export const SYNTH_PROVIDER_KEY = 'provider-secret-12345678901234567890';

/**
 * Writes `opencode.json`, `challenges.json` and `profile.json` for `launch()` into `dir`, sets
 * `SYNTH_PROVIDER_KEY` and registers its removal. `budget` and `os` are written exactly as given.
 */
export function writeLaunchProfile(temp: TempCleanup, dir: string, options: {
  profileId: string;
  challenges: unknown[];
  budget: Record<string, unknown>;
  os: 'macos' | 'linux';
  deployment?: unknown;
}) {
  process.env.SYNTH_PROVIDER_KEY = SYNTH_PROVIDER_KEY;
  temp.register(() => { delete process.env.SYNTH_PROVIDER_KEY; });
  writeFileSync(join(dir, 'opencode.json'), JSON.stringify({
    model: 'fake/model',
    provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:SYNTH_PROVIDER_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } }
  }));
  writeFileSync(join(dir, 'challenges.json'), JSON.stringify({ challenges: options.challenges }));
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({
    profileId: options.profileId,
    opencode: { configPath: 'opencode.json' },
    challenges: 'challenges.json',
    reference: { enabled: false },
    budget: options.budget,
    os: { platform: options.os },
    ...(options.deployment === undefined ? {} : { deployment: options.deployment })
  }));
  return { dir, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs') };
}

const assistant = (id: string, sessionID: string, parentID: string, agent: string, text: string) => ({
  info: { id, sessionID, parentID, role: 'assistant', agent, tokens: { input: 10, output: 5, reasoning: 0 }, finish: 'stop', time: { created: 2, completed: 3 } },
  parts: [{ type: 'text', text }]
});

/** Scripted OpenCode client: a Coordinator root that dispatched one `solver` domain-solver, both idle and finished. */
export function solverLaunchClient() {
  return {
    app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) },
    track: () => undefined,
    session: {
      create: async () => ({ data: { id: 'root' } }),
      promptAsync: async () => ({}),
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: sessionID === 'root' ? undefined : 'root', agent: sessionID === 'root' ? 'coordinator' : 'domain-solver' } }),
      children: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root' ? [{ id: 'solver' }] : [] }),
      messages: async ({ sessionID }: { sessionID: string }) => ({
        data: sessionID === 'root'
          ? [{ info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [{ type: 'tool', tool: 'task', callID: 'disp', state: { metadata: { sessionId: 'solver' } } }] },
             assistant('a1', 'root', 'u1', 'coordinator', 'done')]
          : [{ info: { id: 'u2', role: 'user', time: { created: 1 } }, parts: [] }, assistant('a2', 'solver', 'u2', 'domain-solver', 'ok')]
      }),
      status: async () => ({ data: { root: { type: 'idle' } } }),
      abort: async () => ({ data: true })
    }
  };
}

/** Scripted OpenCode client: a Coordinator root that finishes without dispatching anything. */
export function idleLaunchClient() {
  return {
    track: () => undefined,
    app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) },
    session: {
      create: async () => ({ data: { id: 'root' } }),
      promptAsync: async () => ({}),
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, agent: 'coordinator' } }),
      children: async () => ({ data: [] }),
      messages: async () => ({ data: [{ info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [] }, assistant('a1', 'root', 'u1', 'coordinator', 'done')] }),
      status: async () => ({ data: { root: { type: 'idle' } } }),
      abort: async () => ({ data: true })
    }
  };
}

/** POSTs one control RPC call with the host bearer token and returns the raw response. */
export const postControl = (opts: { controlUrl: string; controlToken: string }, body: Record<string, unknown>) =>
  fetch(opts.controlUrl, { method: 'POST', headers: { authorization: `Bearer ${opts.controlToken}` }, body: JSON.stringify(body) });

/** MVP-1 control fixture: challenge X with the target, Y without; foreground dispatches resolved from the root transcript. */
export function createMvp1Control(temp: TempCleanup, target: string) {
  const { service, dispatchSync, exec } = createControlFixture(temp, {
    runId: 'run-mvp1', store: { redactions: [] }, dispatchTranscript: true, expiresInMs: 120_000,
    budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 10, allowHttpBatch: true },
    challenges: [{ id: 'X', target }, { id: 'Y' }]
  });
  let message = 0;
  const callTool = (sessionID: string, tool: string, args: Record<string, unknown>, callID?: string) =>
    exec(sessionID, tool, args, { ...(callID ? { callID } : {}), messageID: `m-${++message}` });
  return { service, dispatch: dispatchSync, callTool };
}
