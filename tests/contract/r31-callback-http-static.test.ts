import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({
  ...await importOriginal<object>(),
  startManagedOpenCode: fakeBridge.start
}));

import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import {
  ACTIVE_LIMITS,
  CallbackManager,
  CallbackRefused,
  LocalPassiveCallbackBackend,
  MAX_STATIC_HTTP_BODY_BYTES,
  MAX_STATIC_HTTP_SERVES_PER_CHANNEL,
  RemoteHttpOastBackend,
  TOTAL_LIMITS,
  type CallbackBackend,
  type CallbackListenGate,
  type HttpStaticResponse
} from '../../apps/launcher/src/callback-tools.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { startControlRpc } from '../../apps/launcher/src/control-rpc.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { createCtfAgentHooks } from '../../apps/opencode-plugin/src/index.js';

// r31 (G §5.5, 2026-12-07 opt-ins): P1 `budget.allowCallbackHttpStatic` and P3 `budget.callbackMaxActivePerSession`.
// Synthetic data and loopback listeners only; no model, no container.

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  fakeBridge.start.mockReset();
  delete process.env.SYNTH_PROVIDER_KEY;
  for (const f of cleanups.splice(0).reverse()) await f();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const b64 = (text: string | Buffer) => Buffer.from(text).toString('base64');
const localAllowed = { policy: 'allowed' as const, backend: 'local-listener' as const, bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };
const STATIC_MARKER = 'SYNTHETIC-STATIC-BODY-MARKER-31';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Records every backend call; `hold` keeps createChannel pending until released. */
class FakeBackend implements CallbackBackend {
  creates: Array<{ protocol: string; httpResponse?: HttpStaticResponse }> = [];
  closed: string[] = [];
  hold?: Promise<void>;
  stats: Record<string, { totalEvents: number; droppedEvents: number; staticServes?: number }> = {};
  async createChannel(input: { protocol: 'http' | 'tcp'; httpResponse?: HttpStaticResponse }) {
    this.creates.push({ protocol: input.protocol, ...(input.httpResponse ? { httpResponse: input.httpResponse } : {}) });
    const token = `tok-${this.creates.length}`;
    if (this.hold) await this.hold;
    return { token, url: `http://127.0.0.1:1/${token}`, host: '127.0.0.1', port: 1 };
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

/** Counts createChannel calls of a real backend. */
class Counting implements CallbackBackend {
  creates = 0;
  constructor(readonly inner: CallbackBackend) {}
  createChannel(input: Parameters<CallbackBackend['createChannel']>[0]) { this.creates++; return this.inner.createChannel(input); }
  pollChannel(input: Parameters<CallbackBackend['pollChannel']>[0]) { return this.inner.pollChannel(input); }
  closeChannel(token: string) { return this.inner.closeChannel(token); }
  closeAll() { return this.inner.closeAll(); }
}

type LocalInternals = { allChannels: Map<string, { httpResponse?: unknown; responses?: unknown; closed: boolean }>; httpChannels: Map<string, unknown> };
const internals = (backend: LocalPassiveCallbackBackend) => backend as unknown as LocalInternals;
const tokenOf = (manager: CallbackManager, channel: string) => (manager as unknown as { channels: Map<string, { token: string }> }).channels.get(channel)!.token;

function localBackend(listenGate?: CallbackListenGate) {
  const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1', ...(listenGate ? { listenGate } : {}) });
  cleanups.push(() => backend.closeAll());
  return backend;
}

function staticManager(options: { backend?: CallbackBackend; maxActivePerSession?: number } = {}) {
  const manager = new CallbackManager({ config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, ...options });
  cleanups.push(() => manager.closeAll());
  return manager;
}

async function binder(prefix = 'r31-cb-') {
  const dir = await tempDir(prefix);
  return (sessionID: string, challengeId = 'c') => ({ run: 'r', challengeId, sessionID, callbacksDir: join(dir, sessionID) });
}

const portRefused = (port: number) => new Promise<boolean>(resolve => {
  const socket = connect({ host: '127.0.0.1', port });
  socket.once('connect', () => { socket.destroy(); resolve(false); });
  socket.once('error', () => resolve(true));
});

async function fetchBytes(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
}

async function listenHttp(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; origin: string }> {
  const server = createHttpServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function createControlFixture(options: {
  deployment?: unknown;
  budget?: Record<string, unknown>;
  callbackBackend?: CallbackBackend;
}) {
  const dir = await tempDir('r31-ctrl-');
  const materialsDir = join(dir, 'workspace', 'web', 'materials');
  await mkdir(materialsDir, { recursive: true });
  await writeFile(join(materialsDir, 'statement.md'), 'synthetic statement');
  const workdir = join(dir, 'opencode');
  const skillRoot = join(workdir, 'config', 'opencode', 'skills');
  await mkdir(skillRoot, { recursive: true });
  const experienceStore = new ExperienceStore(join(dir, 'experience.sqlite'), []);
  const roles = new Map<string, string>();
  const client = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: sessionID === 'root' ? undefined : 'root', agent: roles.get(sessionID) } }),
      children: async () => ({ data: [] }),
      messages: async () => ({ data: [] }),
      abort: async () => ({ data: true })
    }
  };
  const service = new ControlService({
    runId: 'run-r31',
    client: client as never,
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, ...options.budget } as never,
    expiresAt: Date.now() + 600_000,
    workdir,
    skillRoot,
    challenges: [{ id: 'web', title: 'web', target: null, reachability: null, materials: [], materialsDir }] as never,
    experienceStore,
    redactions: [],
    deployment: options.deployment as never,
    ...(options.callbackBackend ? { callbackBackend: options.callbackBackend } : {}),
    maxConcurrentSolversPerChallenge: 0
  });
  cleanups.push(async () => { await service.stopAll('test end'); experienceStore.close(); });
  service.bindRoot('root');
  let seq = 0;
  const bindChild = async (sessionID: string, role = 'domain-solver') => {
    roles.set(sessionID, role);
    await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role, challenge: 'web' } });
    await service.handle('root', 'tool.before', { tool: 'task', callID: `disp-${sessionID}`, args: { subagent_type: role, background: true } });
    await service.handle('root', 'tool.after', { tool: 'task', callID: `disp-${sessionID}`, metadata: { sessionId: sessionID }, output: 'running' });
    await service.handle(sessionID, 'chat.message', { agent: role });
  };
  const exec = async (sessionID: string, tool: string, args: Record<string, unknown> = {}) => {
    const callID = `call-${++seq}`;
    await service.handle(sessionID, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID, args });
    return service.handle(sessionID, 'tool.execute', { tool, callID, args });
  };
  return { dir, service, bindChild, exec };
}

const localDeployment = { mode: 'local-docker', callback: localAllowed };
const staticArgs = { protocol: 'http', http_response: { status: 200, content_type: 'text/plain; charset=utf-8', body_base64: b64(STATIC_MARKER) } };

describe('1. default refusal and explicit deployment isolation', () => {
  it('CallbackManager refuses http_response before any reservation or backend call unless opt-in, explicit local-docker and local-listener all hold', async () => {
    const bind = await binder();
    const cases: Array<[string, ConstructorParameters<typeof CallbackManager>[0], string]> = [
      ['opt-in omitted', { config: localAllowed, deploymentMode: 'local-docker' }, 'callback http static disabled'],
      ['opt-in false', { config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: false }, 'callback http static disabled'],
      ['mode omitted', { config: localAllowed, allowHttpStatic: true }, 'callback http static disabled'],
      ['remote-competition', { config: localAllowed, deploymentMode: 'remote-competition', allowHttpStatic: true }, 'callback http static disabled'],
      ['remote-http-oast', { config: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://127.0.0.1:9' }, deploymentMode: 'local-docker', allowHttpStatic: true }, 'callback http static disabled'],
      ['disabled', { config: { policy: 'disabled' }, deploymentMode: 'local-docker', allowHttpStatic: true }, 'callback unconfigured'],
      ['prohibited', { config: { policy: 'prohibited' }, deploymentMode: 'local-docker', allowHttpStatic: true }, 'callback prohibited']
    ];
    for (const [name, options, code] of cases) {
      const backend = new FakeBackend();
      const manager = new CallbackManager({ ...options, backend, maxActivePerSession: 1 });
      for (let i = 0; i < 3; i++) {
        const error = await manager.create(bind('s'), staticArgs).then(() => undefined, e => e as CallbackRefused);
        expect(error, name).toBeInstanceOf(CallbackRefused);
        expect(error!.code, name).toBe(code);
        expect(error!.message).not.toContain(STATIC_MARKER);
      }
      expect(backend.creates, name).toEqual([]);
      expect(manager.snapshot().channels, name).toEqual([]);
      expect(manager.snapshot().httpStatic, name).toBe(false);
      // No reservation leaked: with a session cap of 1, a plain channel still fits where the policy allows one.
      if (options!.config!.policy === 'allowed') await expect(manager.create(bind('s'), { protocol: 'http' }), name).resolves.toMatchObject({ protocol: 'http' });
    }

    const enabled = new FakeBackend();
    const manager = new CallbackManager({ config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, backend: enabled });
    expect(manager.snapshot().httpStatic).toBe(true);
    await manager.create(bind('s'), staticArgs);
    expect(enabled.creates[0]!.httpResponse).toEqual({ status: 200, contentType: 'text/plain; charset=utf-8', body: Buffer.from(STATIC_MARKER) });
  });

  it('ControlService refuses http_response before CallbackManager for every non-enabled profile, independent of allowCallbackRespond', async () => {
    const cases: Array<[string, unknown, Record<string, unknown>]> = [
      ['opt-in omitted', localDeployment, {}],
      ['opt-in false', localDeployment, { allowCallbackHttpStatic: false }],
      ['only TCP responses', localDeployment, { allowCallbackRespond: true }],
      ['mode omitted', { callback: localAllowed }, { allowCallbackHttpStatic: true }],
      ['deployment omitted', undefined, { allowCallbackHttpStatic: true }],
      ['callback disabled', { mode: 'local-docker', callback: { policy: 'disabled' } }, { allowCallbackHttpStatic: true }],
      ['callback prohibited', { mode: 'local-docker', callback: { policy: 'prohibited' } }, { allowCallbackHttpStatic: true }],
      ['remote-competition', { mode: 'remote-competition', route: 'vpn', callback: { ...localAllowed, advertiseHost: '192.0.2.10' } }, { allowCallbackHttpStatic: true }],
      ['remote-http-oast', { mode: 'local-docker', callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://127.0.0.1:9' } }, { allowCallbackHttpStatic: true }]
    ];
    for (const [name, deployment, budget] of cases) {
      const backend = new FakeBackend();
      const { service, bindChild, exec } = await createControlFixture({ deployment, budget: { ...budget, callbackMaxActivePerSession: 1 }, callbackBackend: backend });
      await bindChild('ds');
      for (let i = 0; i < 3; i++) await expect(exec('ds', 'callback.create', staticArgs), name).rejects.toThrow('denied: callback http static disabled');
      expect(backend.creates, name).toEqual([]);
      expect(service.callbackSnapshot().channels, name).toEqual([]);
      expect(JSON.stringify(service.audit)).not.toContain(b64(STATIC_MARKER));
      if (name === 'only TCP responses') {
        // The TCP reply opt-in keeps working on its own; the static HTTP opt-in is a separate switch.
        await expect(exec('ds', 'callback.create', { protocol: 'tcp', responses: [b64('R')] }), name).resolves.toMatchObject({ protocol: 'tcp' });
      } else if (name !== 'callback disabled' && name !== 'callback prohibited' && name !== 'deployment omitted') {
        await expect(exec('ds', 'callback.create', { protocol: 'http' }), name).resolves.toMatchObject({ protocol: 'http' });
      }
    }
  });

  it('remote-http-oast never sends a request for http_response (ControlService, CallbackManager and the backend itself)', async () => {
    const seen: string[] = [];
    const oast = await listenHttp((req, res) => { seen.push(`${req.method} ${req.url}`); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'x', host: '127.0.0.1', port: 9 })); });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    cleanups.push(() => fetchSpy.mockRestore());
    const remote = { policy: 'allowed' as const, backend: 'remote-http-oast' as const, endpointUrl: oast.origin };

    const { exec, bindChild } = await createControlFixture({ deployment: { mode: 'local-docker', callback: remote }, budget: { allowCallbackHttpStatic: true } });
    await bindChild('ds');
    await expect(exec('ds', 'callback.create', staticArgs)).rejects.toThrow('denied: callback http static disabled');

    const bind = await binder();
    const manager = new CallbackManager({ config: remote, deploymentMode: 'local-docker', allowHttpStatic: true });
    await expect(manager.create(bind('s'), staticArgs)).rejects.toMatchObject({ code: 'callback http static disabled' });

    const backend = new RemoteHttpOastBackend({ endpointUrl: oast.origin });
    await expect(backend.createChannel({ run: 'r', challengeId: 'c', sessionID: 's', protocol: 'http', httpResponse: { status: 200, contentType: 'text/plain', body: Buffer.from('x') } }))
      .rejects.toMatchObject({ code: 'callback backend' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  describe('launch() refuses an http static opt-in without an explicit local-docker local listener', () => {
    async function makeCase(name: string, budget: Record<string, unknown>, deployment: unknown) {
      const dir = await tempDir(`r31-launch-${name}-`);
      process.env.SYNTH_PROVIDER_KEY = 'provider-secret-12345678901234567890';
      await writeFile(join(dir, 'opencode.json'), JSON.stringify({
        model: 'fake/model',
        provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:SYNTH_PROVIDER_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } }
      }));
      await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'web' }] }));
      await writeFile(join(dir, 'profile.json'), JSON.stringify({
        profileId: name,
        opencode: { configPath: 'opencode.json' },
        challenges: 'challenges.json',
        reference: { enabled: false },
        budget: { wallClockMs: 5000, maxSteps: 5, maxToolJobs: 1, maxObservableTokens: 10000, ...budget },
        os: { platform: 'macos' },
        ...(deployment === undefined ? {} : { deployment })
      }));
      return { dir, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'r1' };
    }

    it.each([
      ['deployment-omitted', undefined],
      ['callback-disabled', { mode: 'local-docker' }],
      ['callback-prohibited', { mode: 'local-docker', callback: { policy: 'prohibited' } }],
      ['remote-competition', { mode: 'remote-competition', route: 'vpn', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '192.0.2.10' } }],
      ['remote-http-oast', { mode: 'local-docker', callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://127.0.0.1:9' } }]
    ])('%s', async (name, deployment) => {
      const cfg = await makeCase(name, { allowCallbackHttpStatic: true }, deployment);
      const err = await launch({ profile: cfg.profile, runsRoot: cfg.runsRoot, runId: cfg.runId, allowHostJobs: true, toolImage: undefined, deadlineMs: 2000 }).then(() => undefined, e => e as Error);
      expect(err?.message).toMatch(/^blocked_configuration: budget\.allowCallbackHttpStatic requires an explicit deployment\.mode local-docker/);
      expect(fakeBridge.start).not.toHaveBeenCalled();
      const rejection = JSON.parse(await readFile(join(cfg.runsRoot, 'r1', 'evidence', 'run-prep-rejection.json'), 'utf8'));
      expect(rejection.reason).toMatch(/allowCallbackHttpStatic/);
    });
  });
});

describe('2. closed http_response parameters (plugin entry and host entry)', () => {
  it('serves a 65536-byte body byte-exactly and refuses every malformed shape before reserving', async () => {
    const bind = await binder();
    const counting = new Counting(localBackend());
    const manager = staticManager({ backend: counting, maxActivePerSession: 1 });
    const max = Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES);
    for (let i = 0; i < max.length; i++) max[i] = (i * 31 + 7) & 0xff;
    const http = (http_response: unknown) => ({ protocol: 'http', http_response });
    const rejected: Array<[string, Record<string, unknown>]> = [
      ['unknown top-level key', { ...staticArgs, headers: { a: 'b' } }],
      ['unknown top-level body_path', { ...staticArgs, body_path: 'work/x' }],
      ['nested body_path', http({ body_base64: b64('A'), body_path: 'work/x' })],
      ['nested headers', http({ body_base64: b64('A'), headers: { location: '/' } })],
      ['null', http(null)],
      ['array', http([b64('A')])],
      ['string', http(b64('A'))],
      ['tcp with http_response', { protocol: 'tcp', http_response: { body_base64: b64('A') } }],
      ['status 204', http({ status: 204, body_base64: '' })],
      ['status 302', http({ status: 302, body_base64: b64('A') })],
      ['status string', http({ status: '200', body_base64: b64('A') })],
      ['mime trailing CR', http({ content_type: 'text/html\r', body_base64: b64('A') })],
      ['mime trailing LF', http({ content_type: 'text/html\n', body_base64: b64('A') })],
      ['mime trailing TAB', http({ content_type: 'text/html\t', body_base64: b64('A') })],
      ['mime inner space', http({ content_type: 'text/ html', body_base64: b64('A') })],
      ['mime extra parameter', http({ content_type: 'text/html; boundary=x', body_base64: b64('A') })],
      ['mime non-ASCII', http({ content_type: 'text/htmlé', body_base64: b64('A') })],
      ['missing body', http({ status: 200 })],
      ['base64 with whitespace', http({ body_base64: 'QU JD' })],
      ['base64 with newline', http({ body_base64: 'QUJD\n' })],
      ['base64 missing padding', http({ body_base64: 'QQ' })],
      ['base64 wrong padding', http({ body_base64: 'QQ=' })],
      ['base64 url alphabet', http({ body_base64: '-_-_' })],
      ['base64 non-zero fill bits', http({ body_base64: 'QR==' })],
      ['decoded 65537 bytes', http({ body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES + 1, 0x41)) })]
    ];
    for (const [name, args] of rejected) {
      const error = await manager.create(bind('s'), args).then(() => undefined, e => e as CallbackRefused);
      expect(error, name).toBeInstanceOf(CallbackRefused);
      expect(error!.code, name).toBe('argument');
    }
    expect(counting.creates).toBe(0);
    expect(manager.snapshot().channels).toEqual([]);

    // The session cap of 1 still has its slot: nothing above reserved one.
    const created = await manager.create(bind('s'), http({ content_type: 'application/octet-stream', body_base64: b64(max) })) as { url: string };
    const got = await fetchBytes(`${created.url}/any/sub/path?q=1`);
    expect(got.status).toBe(200);
    expect(got.type).toBe('application/octet-stream');
    expect(got.body.equals(max)).toBe(true);
    const notFound = await manager.create(bind('t'), http({ status: 404, body_base64: b64('gone') })) as { url: string };
    expect(await fetchBytes(notFound.url)).toMatchObject({ status: 404, type: 'application/octet-stream', body: Buffer.from('gone') });
    const empty = await manager.create(bind('u'), http({ body_base64: '' })) as { url: string };
    expect(await fetchBytes(empty.url)).toMatchObject({ status: 200, body: Buffer.alloc(0) });
  });

  it('the plugin tool entry refuses unknown top-level and nested keys without contacting the host; the host refuses the same args', async () => {
    const { service, bindChild, exec } = await createControlFixture({ deployment: localDeployment, budget: { allowCallbackHttpStatic: true } });
    await bindChild('ds');
    const seen: string[] = [];
    const rpc = await startControlRpc(async (sessionID, operation, input, signal) => {
      seen.push(`${operation}:${String((input as { tool?: unknown }).tool)}`);
      return service.handle(sessionID, operation, input, signal);
    });
    cleanups.push(() => rpc.close());
    const hooks = createCtfAgentHooks({ controlUrl: rpc.url, controlToken: rpc.token, tools: ['callback.create'] });
    expect(Object.keys(hooks.tool!.ctf_callback_create!.args).sort()).toEqual(['http_response', 'http_routes', 'label', 'protocol', 'responses', 'tcp_framing']);
    const context = { sessionID: 'ds', messageID: 'm1', agent: 'domain-solver', directory: '/', worktree: '/', abort: new AbortController().signal, metadata() {}, ask: async () => {} };
    let seq = 0;
    const viaPlugin = async (args: Record<string, unknown>) => {
      const output = { args: structuredClone(args) };
      await hooks['tool.execute.before']!({ sessionID: 'ds', tool: 'ctf_callback_create', callID: `p-${++seq}` } as never, output as never);
      const result = await hooks.tool!.ctf_callback_create!.execute(output.args as never, context as never) as { output: string };
      return JSON.parse(result.output) as { url: string };
    };

    const ok = await viaPlugin(staticArgs);
    expect((await fetchBytes(ok.url)).body.toString()).toBe(STATIC_MARKER);
    const before = seen.length;
    const bad: Array<Record<string, unknown>> = [
      { ...staticArgs, extra: 1 },
      { ...staticArgs, body_path: 'work/x' },
      { protocol: 'http', http_response: { body_base64: b64('A'), body_path: 'work/x' } },
      { protocol: 'http', http_response: { body_base64: b64('A'), headers: { location: '/' } } },
      { protocol: 'http', http_response: null },
      { protocol: 'http', http_response: [] },
      { protocol: 'http', http_response: { status: 302, body_base64: b64('A') } }
    ];
    for (const args of bad) {
      await expect(viaPlugin(args)).rejects.toThrow('denied: argument');
      await expect(exec('ds', 'callback.create', args)).rejects.toThrow('denied: argument');
    }
    expect(seen.slice(before).filter(s => s.startsWith('tool.before:ctf_callback_create') || s.startsWith('tool.execute:callback.create'))).toEqual([]);
    expect(service.callbackSnapshot().channels).toHaveLength(1);
  });
});

describe('3. revocation, start-up races and counters', () => {
  it('answers an empty 404 when the channel closes after the request was admitted, and tolerates a destroyed socket', async () => {
    const backend = localBackend();
    const response: HttpStaticResponse = { status: 200, contentType: 'text/plain', body: Buffer.from(STATIC_MARKER) };
    const ch = await backend.createChannel({ protocol: 'http', httpResponse: response });
    const url = new URL(ch.url!);
    const reply = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { 'content-length': '10' } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject);
      req.write('12345');
      setTimeout(() => { void backend.closeChannel(ch.token).then(() => req.end('67890')); }, 80);
    });
    expect(reply).toEqual({ status: 404, body: '' });
    expect((await backend.pollChannel({ token: ch.token, cursor: 0, limit: 50, waitMs: 0, signal: new AbortController().signal })).staticServes).toBe(0);

    // Socket destroyed mid-body, before and after a close: nothing throws and the listener keeps serving.
    for (const closeFirst of [false, true]) {
      const other = await backend.createChannel({ protocol: 'http', httpResponse: response });
      const u = new URL(other.url!);
      const req = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-length': '10' } });
      req.on('error', () => {});
      req.write('12345');
      await sleep(50);
      if (closeFirst) await backend.closeChannel(other.token);
      req.destroy();
      await sleep(50);
      if (!closeFirst) await expect(backend.closeChannel(other.token)).resolves.toMatchObject({ staticServes: 0 });
    }
    const fresh = await backend.createChannel({ protocol: 'http', httpResponse: response });
    expect((await fetchBytes(fresh.url!)).body.toString()).toBe(STATIC_MARKER);
  });

  function gated() {
    const gates: Array<{ kind: 'http' | 'tcp'; server: { address(): unknown; listening: boolean }; proceed: () => void }> = [];
    let notify: (() => void) | undefined;
    const reached = () => new Promise<void>(resolve => { if (gates.length) resolve(); else notify = resolve; });
    const backend = localBackend((info, proceed) => { gates.push({ ...info, proceed }); notify?.(); });
    return { backend, gates, reached };
  }

  for (const protocol of ['http', 'tcp'] as const) {
    for (const order of ['closeAll before the listen callback, which never runs', 'listen callback arrives after closeAll'] as const) {
      it(`${protocol} start-up race: ${order}`, async () => {
        const bind = await binder();
        const { backend, gates, reached } = gated();
        const counting = new Counting(backend);
        const manager = staticManager({ backend: counting });
        const args = protocol === 'http' ? staticArgs : { protocol: 'tcp', responses: [b64('R')] };
        const outcome = manager.create(bind('s'), args).then(() => 'resolved' as const, e => e as CallbackRefused);
        await reached();
        const gate = gates[0]!;
        expect(gate.kind).toBe(protocol);
        const port = (gate.server.address() as AddressInfo).port;
        await manager.closeAll();
        if (order === 'listen callback arrives after closeAll') gate.proceed();
        const settled = await outcome;
        expect(settled).toBeInstanceOf(CallbackRefused);
        expect((settled as CallbackRefused).code).toBe('callback backend');
        await sleep(20);
        expect(gate.server.listening).toBe(false);
        expect(await portRefused(port)).toBe(true);
        expect(internals(backend).allChannels.size).toBe(0);
        expect(internals(backend).httpChannels.size).toBe(0);
        expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: false });
        // Stopped: refused before reserve(), the backend is never asked again.
        await expect(manager.create(bind('s'), { protocol: 'http' })).rejects.toMatchObject({ code: 'cancelled' });
        await expect(backend.createChannel({ protocol })).rejects.toMatchObject({ code: 'callback backend' });
        expect(counting.creates).toBe(1);
        expect(gates).toHaveLength(1);
      });
    }
  }

  it('closes a create that finishes after closeAll without registering it, and records cleanupUnknown when it outlasts the grace period', async () => {
    const bind = await binder();
    // Settles within the grace period: closed, never registered, cleanup known.
    {
      let release!: () => void;
      const backend = new FakeBackend();
      backend.hold = new Promise<void>(r => { release = r; });
      const manager = staticManager({ backend });
      const pending = manager.create(bind('s'), staticArgs).then(() => 'resolved' as const, e => e as CallbackRefused);
      await sleep(0);
      const closing = manager.closeAll();
      release();
      await closing;
      expect((await pending as CallbackRefused).code).toBe('cancelled');
      expect(backend.closed).toEqual(['tok-1']);
      expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: false });
    }
    // Outlasts the grace period: cleanupUnknown stays true, the late close is not reported as done.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    const backend = new FakeBackend();
    backend.hold = new Promise<void>(r => { release = r; });
    const manager = new CallbackManager({ config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, backend });
    const pending = manager.create(bind('s'), staticArgs).then(() => 'resolved' as const, e => e as CallbackRefused);
    await Promise.resolve();
    const closing = manager.closeAll();
    await vi.advanceTimersByTimeAsync(4001);
    await closing;
    expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: true });
    vi.useRealTimers();
    release();
    expect((await pending as CallbackRefused).code).toBe('cancelled');
    expect(backend.closed).toEqual(['tok-1']);
    expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: true });
  });

  it('serves at most one more static response when concurrent requests complete after 49, and dropped events never restore the allowance', async () => {
    const bind = await binder();
    const manager = staticManager();
    const created = await manager.create(bind('s'), staticArgs) as { channel: string; url: string };
    for (let i = 0; i < MAX_STATIC_HTTP_SERVES_PER_CHANNEL - 1; i++) {
      const got = await fetchBytes(`${created.url}/${i}`);
      expect(got.status).toBe(200);
      expect(got.body.toString()).toBe(STATIC_MARKER);
    }
    const burst = await Promise.all(Array.from({ length: 6 }, (_, i) => fetchBytes(`${created.url}/burst/${i}`, { method: 'POST', body: 'z' })));
    expect(burst.filter(r => r.status === 200 && r.body.toString() === STATIC_MARKER)).toHaveLength(1);
    expect(burst.filter(r => r.status === 404 && r.body.length === 0)).toHaveLength(5);
    // 55 requests against a 50-event channel: 5 dropped, the static allowance stays spent.
    expect(await fetchBytes(`${created.url}/after`)).toMatchObject({ status: 404, body: Buffer.alloc(0) });
    const polled = await manager.poll(bind('s'), { channel: created.channel, limit: 50 }, new AbortController().signal);
    expect(polled).toMatchObject({ totalEvents: 56, droppedEvents: 6 });
    expect(manager.snapshot().channels[0]).toMatchObject({ staticServes: MAX_STATIC_HTTP_SERVES_PER_CHANNEL, totalEvents: 56, droppedEvents: 6 });
  });

  it('records exact integer staticServes for never-polled channels through closeSession() and closeAll()', async () => {
    const bind = await binder();
    const manager = staticManager();
    const a = await manager.create(bind('s'), staticArgs) as { channel: string; url: string };
    const plain = await manager.create(bind('s'), { protocol: 'http' }) as { channel: string; url: string };
    for (let i = 0; i < 3; i++) expect((await fetchBytes(a.url)).status).toBe(200);
    expect(await fetchBytes(plain.url)).toMatchObject({ status: 200, body: Buffer.alloc(0) });
    await manager.closeSession('s');
    const bySession = Object.fromEntries(manager.snapshot().channels.map(c => [c.channel, c]));
    expect(bySession[a.channel]).toMatchObject({ open: false, staticServes: 3, totalEvents: 3 });
    expect(bySession[plain.channel]).toMatchObject({ open: false, staticServes: 0, totalEvents: 1 });

    const manager2 = staticManager();
    const b = await manager2.create(bind('t'), staticArgs) as { channel: string; url: string };
    for (let i = 0; i < 2; i++) expect((await fetchBytes(b.url)).status).toBe(200);
    await manager2.closeAll();
    const snap = manager2.snapshot().channels[0]!;
    expect(snap).toMatchObject({ open: false, staticServes: 2, totalEvents: 2 });
    for (const c of [...manager.snapshot().channels, snap]) expect(Number.isInteger(c.staticServes)).toBe(true);

    // Backends that report no or non-finite counters never produce NaN.
    const fake = new FakeBackend();
    const manager3 = staticManager({ backend: fake });
    const c1 = await manager3.create(bind('u'), staticArgs) as { channel: string };
    await manager3.create(bind('u'), staticArgs);
    fake.stats = { 'tok-2': { totalEvents: 1, droppedEvents: 0, staticServes: Number.NaN } };
    await manager3.close(bind('u'), { channel: c1.channel });
    await manager3.closeAll();
    expect(manager3.snapshot().channels.map(c => c.staticServes)).toEqual([0, 0]);
    expect(manager3.snapshot().channels.every(c => Number.isInteger(c.staticServes))).toBe(true);
  });
});

describe('4. buffer release and redaction', () => {
  it('drops httpResponse and responses on close, closeSession and closeAll; refusals and snapshots never carry the body', async () => {
    const bind = await binder();
    const backend = localBackend();
    const manager = staticManager({ backend });
    const state = (channel: string) => internals(backend).allChannels.get(tokenOf(manager, channel))!;
    const make = async (sessionID: string) => {
      const http = await manager.create(bind(sessionID), staticArgs) as { channel: string };
      const tcp = await manager.create(bind(sessionID), { protocol: 'tcp', responses: [b64(STATIC_MARKER)] }) as { channel: string };
      expect(state(http.channel).httpResponse).toBeDefined();
      expect(state(tcp.channel).responses).toBeDefined();
      return [http.channel, tcp.channel];
    };
    const released = (channel: string) => {
      expect(state(channel).closed).toBe(true);
      expect(state(channel).httpResponse).toBeUndefined();
      expect(state(channel).responses).toBeUndefined();
    };
    const single = await make('one');
    for (const channel of single) await manager.close(bind('one'), { channel });
    single.forEach(released);
    const session = await make('two');
    await manager.closeSession('two');
    session.forEach(released);
    const all = await make('three');
    const refused = await manager.create(bind('three'), { ...staticArgs, protocol: 'tcp' }).then(() => undefined, e => e as Error);
    expect(refused!.message).not.toContain(STATIC_MARKER);
    expect(refused!.message).not.toContain(b64(STATIC_MARKER));
    await manager.closeAll();
    all.forEach(released);
    const snapshot = JSON.stringify(manager.snapshot());
    expect(snapshot).not.toContain(STATIC_MARKER);
    expect(snapshot).not.toContain(b64(STATIC_MARKER));
  });
});

describe('5. P3 session active cap: pass-through and per-instance isolation', () => {
  it('keeps frozen 4/8/16 and 32/64/128 defaults and rejects out-of-range values at the profile and constructors', async () => {
    expect(Object.isFrozen(ACTIVE_LIMITS)).toBe(true);
    expect(Object.isFrozen(TOTAL_LIMITS)).toBe(true);
    expect({ ...ACTIVE_LIMITS }).toEqual({ session: 4, challenge: 8, run: 16 });
    expect({ ...TOTAL_LIMITS }).toEqual({ session: 32, challenge: 64, run: 128 });
    expect(new CallbackManager().snapshot().limits).toEqual({ active: { session: 4, challenge: 8, run: 16 }, total: { session: 32, challenge: 64, run: 128 } });
    expect(new CallbackManager({ maxActivePerSession: 6 }).snapshot().limits.active).toEqual({ session: 6, challenge: 8, run: 16 });
    expect({ ...ACTIVE_LIMITS }).toEqual({ session: 4, challenge: 8, run: 16 });

    const schema = JSON.parse(readFileSync('config/release-profile.schema.json', 'utf8'));
    expect(schema.properties.budget.properties.callbackMaxActivePerSession).toMatchObject({ type: 'integer', minimum: 1, maximum: 6 });
    expect(schema.properties.budget.properties.allowCallbackHttpStatic).toMatchObject({ type: 'boolean' });

    const dir = await tempDir('r31-profile-');
    const load = async (extra: Record<string, unknown>) => {
      const file = join(dir, `p-${Math.random().toString(36).slice(2)}.json`);
      await writeFile(file, JSON.stringify({ profileId: 'p', opencode: { configPath: './opencode.json' }, reference: { enabled: false },
        budget: { wallClockMs: 1000, maxSteps: 5, maxToolJobs: 1, maxObservableTokens: 1000, ...extra }, os: { platform: 'macos' } }));
      return loadReleaseProfile(file);
    };
    expect((await load({})).budget.callbackMaxActivePerSession).toBeUndefined();
    for (const ok of [1, 4, 6]) expect((await load({ callbackMaxActivePerSession: ok })).budget.callbackMaxActivePerSession).toBe(ok);
    for (const bad of [0, 7, 2.5, '4', null, -1]) await expect(load({ callbackMaxActivePerSession: bad })).rejects.toThrow('invalid budget.callbackMaxActivePerSession');
    await expect(load({ allowCallbackHttpStatic: 'yes' })).rejects.toThrow('invalid budget.allowCallbackHttpStatic');
    expect((await load({ allowCallbackHttpStatic: true })).budget.allowCallbackHttpStatic).toBe(true);

    for (const bad of [0, 7, 1.5, Number.NaN]) {
      expect(() => new CallbackManager({ maxActivePerSession: bad })).toThrow('invalid callback max active per session');
      await expect(createControlFixture({ deployment: localDeployment, budget: { callbackMaxActivePerSession: bad } })).rejects.toThrow('invalid callback max active per session');
    }
  });

  it('coexisting ControlServices (4, 6 and 2) enforce their own session caps with matching hints, audit and snapshots', async () => {
    const fixtures = [];
    for (const limit of [undefined, 6, 2]) {
      const backend = new FakeBackend();
      const fixture = await createControlFixture({ deployment: localDeployment, budget: limit === undefined ? {} : { callbackMaxActivePerSession: limit }, callbackBackend: backend });
      await fixture.bindChild('ds');
      fixtures.push({ ...fixture, limit: limit ?? 4, backend });
    }
    // Interleave creates across instances: each fills only its own cap.
    for (let round = 0; round < 6; round++) {
      for (const f of fixtures) if (round < f.limit) await expect(f.exec('ds', 'callback.create', { protocol: 'http' })).resolves.toMatchObject({ protocol: 'http' });
    }
    for (const f of fixtures) {
      const error = await f.exec('ds', 'callback.create', { protocol: 'http' }).then(() => undefined, e => e as Error);
      expect(error!.message).toBe(`denied: callback session active limit. this session already has ${f.limit} open passive callback channels; read and callback.close one you no longer need before creating another.`);
      const audit = f.service.audit.filter(a => !a.allow && (a.detail as { tool?: string } | undefined)?.tool === 'callback.create').at(-1)!;
      expect(JSON.parse(String((audit.detail as { error?: string }).error))).toEqual({ scope: 'session', kind: 'active', count: f.limit, limit: f.limit });
      expect(f.service.callbackSnapshot().limits).toEqual({ active: { session: f.limit, challenge: 8, run: 16 }, total: { session: 32, challenge: 64, run: 128 } });
      expect(f.service.callbackSnapshot().channels).toHaveLength(f.limit);
      expect(f.backend.creates).toHaveLength(f.limit);
    }
  });

  it('launch() passes callbackMaxActivePerSession 6 and allowCallbackHttpStatic true through to the plugin path and callbacks.json', async () => {
    const dir = await tempDir('r31-launch-e2e-');
    const target = await listenHttp((_q, r) => r.end('ok'));
    process.env.SYNTH_PROVIDER_KEY = 'provider-secret-12345678901234567890';
    await writeFile(join(dir, 'opencode.json'), JSON.stringify({
      model: 'fake/model',
      provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:SYNTH_PROVIDER_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } }
    }));
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'web', target: { protocol: 'http', url: target.origin } }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({
      profileId: 'r31-e2e',
      opencode: { configPath: 'opencode.json' },
      challenges: 'challenges.json',
      reference: { enabled: false },
      budget: { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 2, maxObservableTokens: 10000, allowCallbackHttpStatic: true, callbackMaxActivePerSession: 6 },
      os: { platform: 'macos' },
      deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'verified' } }
    }));
    let capturedOpts!: { controlUrl: string; controlToken: string };
    const client = {
      app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) },
      session: {
        create: async () => ({ data: { id: 'root' } }),
        promptAsync: async () => ({}),
        get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: sessionID === 'root' ? undefined : 'root', agent: sessionID === 'root' ? 'coordinator' : 'domain-solver' } }),
        children: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root' ? [{ id: 'solver' }] : [] }),
        messages: async ({ sessionID }: { sessionID: string }) => ({
          data: sessionID === 'root'
            ? [{ info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [{ type: 'tool', tool: 'task', callID: 'disp', state: { metadata: { sessionId: 'solver' } } }] },
               { info: { id: 'a1', sessionID: 'root', parentID: 'u1', role: 'assistant', agent: 'coordinator', tokens: { input: 10, output: 5, reasoning: 0 }, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'done' }] }]
            : [{ info: { id: 'u2', role: 'user', time: { created: 1 } }, parts: [] },
               { info: { id: 'a2', sessionID: 'solver', parentID: 'u2', role: 'assistant', agent: 'domain-solver', tokens: { input: 10, output: 5, reasoning: 0 }, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'ok' }] }]
        }),
        status: async () => ({ data: { root: { type: 'idle' } } }),
        abort: async () => ({ data: true })
      }
    };
    fakeBridge.start.mockImplementation(async (opts: { config: { plugin: Array<[string, { controlUrl: string; controlToken: string }]> } }) => {
      capturedOpts = opts.config.plugin[0]![1];
      return { client, close: async () => {}, version: 'fake-1' };
    });

    const observed: { served?: string; denial?: string; opened?: number } = {};
    const res = await launch({
      allowHostJobs: true,
      profile: join(dir, 'profile.json'),
      runsRoot: join(dir, 'runs'),
      runId: 'r-e2e',
      deadlineMs: 8000,
      onStarted: async ({ rootId }) => {
        const hooks = createCtfAgentHooks({ ...capturedOpts, tools: ['challenge.list', 'callback.create'] });
        await hooks['chat.params']!({ sessionID: rootId, agent: 'coordinator', model: { providerID: 'fake', id: 'model' } } as never, { maxOutputTokens: 1000 } as never);
        await fetch(capturedOpts.controlUrl, {
          method: 'POST', headers: { authorization: `Bearer ${capturedOpts.controlToken}` },
          body: JSON.stringify({ sessionID: rootId, operation: 'tool.execute', input: { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'web' } } })
        });
        await hooks['tool.execute.before']!({ sessionID: rootId, tool: 'task', callID: 'disp' }, { args: { subagent_type: 'domain-solver' } });
        await hooks['chat.message']!({ sessionID: 'solver', agent: 'domain-solver' } as never, {} as never);
        const context = { sessionID: 'solver', messageID: 'm1', agent: 'domain-solver', directory: '/', worktree: '/', abort: new AbortController().signal, metadata() {}, ask: async () => {} };
        let seq = 0;
        const create = async (args: Record<string, unknown>) => {
          const output = { args: structuredClone(args) };
          await hooks['tool.execute.before']!({ sessionID: 'solver', tool: 'ctf_callback_create', callID: `cb-${++seq}` } as never, output as never);
          const result = await hooks.tool!.ctf_callback_create!.execute(output.args as never, context as never) as { output: string };
          return JSON.parse(result.output) as { url: string };
        };
        const first = await create(staticArgs);
        observed.served = (await fetchBytes(first.url)).body.toString();
        observed.opened = 1;
        for (let i = 0; i < 5; i++) { await create({ protocol: 'http' }); observed.opened++; }
        observed.denial = await create({ protocol: 'http' }).then(() => 'created', e => (e as Error).message);
        await hooks['tool.execute.after']!({ sessionID: rootId, tool: 'task', callID: 'disp', args: {} }, { title: 'done', output: '<task id="solver" state="completed">\n</task>', metadata: { parentSessionId: rootId, sessionId: 'solver' } });
      }
    });

    expect(res.status).toBe('completed');
    expect(observed).toEqual({ served: STATIC_MARKER, opened: 6, denial: expect.stringContaining('denied: callback session active limit. this session already has 6 open') });
    const evidence = JSON.parse(await readFile(join(dir, 'runs', 'r-e2e', 'evidence', 'callbacks.json'), 'utf8'));
    expect(evidence).toMatchObject({ backend: 'local-listener', httpStatic: true, limits: { active: { session: 6, challenge: 8, run: 16 }, total: { session: 32, challenge: 64, run: 128 } } });
    expect(evidence.channels).toHaveLength(6);
    expect(evidence.channels.map((c: { staticServes: number }) => c.staticServes)).toEqual([1, 0, 0, 0, 0, 0]);
    expect(evidence.channels.every((c: { open: boolean }) => c.open === false)).toBe(true);
    expect(JSON.stringify(evidence)).not.toContain(b64(STATIC_MARKER));
  });
});
