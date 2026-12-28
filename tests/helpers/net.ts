import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { CallbackManager } from '../../apps/launcher/src/callback-tools.js';
import { LocalPassiveCallbackBackend, type CallbackListenGate } from '../../apps/launcher/src/callback/local-backend.js';
import type { CallbackBackend, HttpStaticResponse } from '../../apps/launcher/src/callback/types.js';
import type { TempCleanup } from './temp-cleanup.js';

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
