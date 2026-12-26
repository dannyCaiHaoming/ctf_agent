import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';

const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/pi-bridge', async importOriginal => ({
  ...await importOriginal<object>(),
  startManagedPi: fakeBridge.start
}));

import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import {
  ACTIVE_LIMITS,
  CallbackManager,
  CallbackRefused,
  LocalPassiveCallbackBackend,
  MAX_EVENT_BYTES,
  MAX_STATIC_HTTP_BODY_BYTES,
  MAX_STATIC_HTTP_ROUTES,
  MAX_STATIC_HTTP_SERVES_PER_CHANNEL,
  RemoteHttpOastBackend,
  TOTAL_LIMITS,
  type CallbackBackend,
  type CallbackListenGate,
  type HttpStaticResponse,
  type RawCallbackEvent,
  type TcpFraming
} from '../../apps/launcher/src/callback-tools.js';
import { startControlRpc } from '../../apps/launcher/src/control-rpc.js';
import { launch } from '../../apps/launcher/src/launch.js';
import type { StartManagedPiOptions } from '@ctf/pi-bridge';
import { schemaKeys } from './helpers/pi-contract-harness.js';
import { createExtensionHarness } from './helpers/pi-extension-test-harness.js';
import { controlEndpoint, controlRpc, fakeManagedPi } from './helpers/pi-launch-fixture.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import {
  CountingCallbackBackend, RecordingCallbackBackend, b64, callbackBinder, channelToken, createControlFixture, fetchBytes, listenHttp,
  localCallbackBackend, portRefused, postControl, realTempDir, solverLaunchClient, trackedCallbackManager, writeLaunchProfile
} from './helpers/http-and-callback-harness.js';
import { sleep } from './helpers/async-utils.js';

// Static callback replies and TCP framing (V17-P3): r31 (G §5.5, 2026-12-07 opt-ins) P1 `budget.allowCallbackHttpStatic` and
// P3 `budget.callbackMaxActivePerSession`, and V8 dispatch 1 (§2.1) `tcp_framing` / `http_routes`. Synthetic data and loopback
// listeners only; no model, no container, no external network.

const temp = useTempCleanup({ before: () => { vi.useRealTimers(); fakeBridge.start.mockReset(); }, after: () => { vi.restoreAllMocks(); } });

const localAllowed = { policy: 'allowed' as const, backend: 'local-listener' as const, bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };
const localBackend = (listenGate?: CallbackListenGate) => localCallbackBackend(temp, listenGate);

// ---------------------------------------------------------------- r31 static HTTP replies and the session active cap

const STATIC_MARKER = 'SYNTHETIC-STATIC-BODY-MARKER-31';
/** Records every backend call; `hold` keeps createChannel pending until released. */
const FakeBackend = RecordingCallbackBackend;
/** Counts createChannel calls of a real backend. */
const Counting = CountingCallbackBackend;

type LocalInternals = { allChannels: Map<string, { httpResponse?: unknown; responses?: unknown; closed: boolean }>; httpChannels: Map<string, unknown> };
const internals = (backend: LocalPassiveCallbackBackend) => backend as unknown as LocalInternals;
const tokenOf = channelToken;

function staticManager(options: { backend?: CallbackBackend; maxActivePerSession?: number } = {}) {
  return trackedCallbackManager(temp, { config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, ...options });
}
const binder = (prefix = 'r31-cb-') => callbackBinder(temp, prefix);

async function r31Control(options: { deployment?: unknown; budget?: Record<string, unknown>; callbackBackend?: CallbackBackend }) {
  const { dir, service, dispatch, exec } = await createControlFixture(temp, {
    runId: 'run-r31', statement: true, store: { redactions: [] }, redactions: [],
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, ...options.budget } as never,
    deployment: options.deployment, callbackBackend: options.callbackBackend, maxConcurrentSolversPerChallenge: 0
  });
  const bindChild = (sessionID: string, role = 'domain-solver') => dispatch(sessionID, role, 'web');
  return { dir, service, bindChild, exec };
}

const localDeployment = { mode: 'local-docker', callback: localAllowed };
const staticArgs = { protocol: 'http', http_response: { status: 200, content_type: 'text/plain; charset=utf-8', body_base64: b64(STATIC_MARKER) } };

describe('1. default refusal and explicit deployment isolation', () => {
  it('CallbackManager refuses http_response before any reservation or backend call unless opt-in, explicit local-docker and local-listener all hold', async () => {
    const bind = binder();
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
      const { service, bindChild, exec } = await r31Control({ deployment, budget: { ...budget, callbackMaxActivePerSession: 1 }, callbackBackend: backend });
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
    const oast = await listenHttp(temp, (req, res) => { seen.push(`${req.method} ${req.url}`); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'x', host: '127.0.0.1', port: 9 })); });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    temp.register(() => fetchSpy.mockRestore());
    const remote = { policy: 'allowed' as const, backend: 'remote-http-oast' as const, endpointUrl: oast.origin };

    const { exec, bindChild } = await r31Control({ deployment: { mode: 'local-docker', callback: remote }, budget: { allowCallbackHttpStatic: true } });
    await bindChild('ds');
    await expect(exec('ds', 'callback.create', staticArgs)).rejects.toThrow('denied: callback http static disabled');

    const bind = binder();
    const manager = new CallbackManager({ config: remote, deploymentMode: 'local-docker', allowHttpStatic: true });
    await expect(manager.create(bind('s'), staticArgs)).rejects.toMatchObject({ code: 'callback http static disabled' });

    const backend = new RemoteHttpOastBackend({ endpointUrl: oast.origin });
    await expect(backend.createChannel({ run: 'r', challengeId: 'c', sessionID: 's', protocol: 'http', httpResponse: { status: 200, contentType: 'text/plain', body: Buffer.from('x') } }))
      .rejects.toMatchObject({ code: 'callback backend' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  describe('launch() refuses an http static opt-in without an explicit local-docker local listener', () => {
    function makeCase(name: string, budget: Record<string, unknown>, deployment: unknown) {
      const cfg = writeLaunchProfile(temp, realTempDir(temp, `r31-launch-${name}-`), {
        profileId: name,
        challenges: [{ id: 'web' }],
        budget: { wallClockMs: 5000, maxSteps: 5, maxToolJobs: 1, maxObservableTokens: 10000, ...budget },
        os: 'macos',
        deployment
      });
      return { ...cfg, runId: 'r1' };
    }

    it.each([
      ['deployment-omitted', undefined],
      ['callback-disabled', { mode: 'local-docker' }],
      ['callback-prohibited', { mode: 'local-docker', callback: { policy: 'prohibited' } }],
      ['remote-competition', { mode: 'remote-competition', route: 'vpn', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '192.0.2.10' } }],
      ['remote-http-oast', { mode: 'local-docker', callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://127.0.0.1:9' } }]
    ])('%s', async (name, deployment) => {
      const cfg = makeCase(name, { allowCallbackHttpStatic: true }, deployment);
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
    const bind = binder();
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
    const { service, bindChild, exec } = await r31Control({ deployment: localDeployment, budget: { allowCallbackHttpStatic: true } });
    await bindChild('ds');
    const seen: string[] = [];
    const rpc = await startControlRpc(async (sessionID, operation, input, signal) => {
      seen.push(`${operation}:${String((input as { tool?: unknown }).tool)}`);
      return service.handle(sessionID, operation, input, signal);
    });
    temp.register(() => rpc.close());
    const h = await createExtensionHarness(temp, { controlUrl: rpc.url, controlToken: rpc.token, tools: ['callback.create'] });
    await h.start('ds', 'domain-solver'); h.assistant('ds', 'msg_a1');
    expect(schemaKeys('callback.create')).toEqual(['http_response', 'http_routes', 'label', 'protocol', 'responses', 'tcp_framing']);
    let seq = 0;
    const viaPlugin = async (args: Record<string, unknown>) => {
      const out = await h.callTool('ds', 'ctf_callback_create', `p-${++seq}`, structuredClone(args));
      if (out.isError) throw new Error(out.text);
      return JSON.parse(out.text) as { url: string };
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
        const bind = binder();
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
    const bind = binder();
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
    const bind = binder();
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
    const bind = binder();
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
    const bind = binder();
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

    const dir = realTempDir(temp, 'r31-profile-');
    const load = async (extra: Record<string, unknown>) => {
      const file = join(dir, `p-${Math.random().toString(36).slice(2)}.json`);
      await writeFile(file, JSON.stringify({ profileId: 'p', pi: { configPath: './pi.json' }, reference: { enabled: false },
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
      await expect(r31Control({ deployment: localDeployment, budget: { callbackMaxActivePerSession: bad } })).rejects.toThrow('invalid callback max active per session');
    }
  });

  it('coexisting ControlServices (4, 6 and 2) enforce their own session caps with matching hints, audit and snapshots', async () => {
    const fixtures = [];
    for (const limit of [undefined, 6, 2]) {
      const backend = new FakeBackend();
      const fixture = await r31Control({ deployment: localDeployment, budget: limit === undefined ? {} : { callbackMaxActivePerSession: limit }, callbackBackend: backend });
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
    const target = await listenHttp(temp, (_q, r) => r.end('ok'));
    const { dir } = writeLaunchProfile(temp, realTempDir(temp, 'r31-launch-e2e-'), {
      profileId: 'r31-e2e',
      challenges: [{ id: 'web', target: { protocol: 'http', url: target.origin } }],
      budget: { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 2, maxObservableTokens: 10000, allowCallbackHttpStatic: true, callbackMaxActivePerSession: 6 },
      os: 'macos',
      deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'verified' } }
    });
    let capturedOpts!: { controlUrl: string; controlToken: string };
    const client = solverLaunchClient();
    fakeBridge.start.mockImplementation(async (opts: StartManagedPiOptions) => {
      capturedOpts = controlEndpoint(opts);
      return fakeManagedPi(client, { version: 'fake-1' });
    });

    const observed: { served?: string; denial?: string; opened?: number } = {};
    const res = await launch({
      allowHostJobs: true,
      profile: join(dir, 'profile.json'),
      runsRoot: join(dir, 'runs'),
      runId: 'r-e2e',
      deadlineMs: 8000,
      onStarted: async ({ rootId }) => {
        const call = (sessionID: string, operation: string, input: unknown) => controlRpc(capturedOpts, sessionID, operation, input);
        await call(rootId, 'context.prepare', { placement: 'chat.message' });
        await call(rootId, 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'web' } });
        await call(rootId, 'tool.before', { tool: 'task', callID: 'disp', args: { subagent_type: 'domain-solver' } });
        await call('solver', 'chat.message', { agent: 'domain-solver', messageID: 'u2', parts: [{ type: 'text', text: 'dispatch' }] });
        await call('solver', 'context.prepare', { placement: 'chat.message', messageID: 'u2' });
        let seq = 0;
        const create = async (args: Record<string, unknown>) => {
          const callID = `cb-${++seq}`;
          await call('solver', 'tool.before', { tool: 'ctf_callback_create', callID, args });
          const result = await call('solver', 'tool.execute', { tool: 'callback.create', callID, messageID: 'm1', args: structuredClone(args) }) as { url: string };
          await call('solver', 'tool.after', { tool: 'callback.create', callID, output: JSON.stringify(result) });
          return result;
        };
        const first = await create(staticArgs);
        observed.served = (await fetchBytes(first.url)).body.toString();
        observed.opened = 1;
        for (let i = 0; i < 5; i++) { await create({ protocol: 'http' }); observed.opened++; }
        observed.denial = await create({ protocol: 'http' }).then(() => 'created', e => (e as Error).message);
        await call(rootId, 'tool.after', { tool: 'task', callID: 'disp', output: '<task id="solver" state="completed">\n</task>', metadata: { parentSessionId: rootId, sessionId: 'solver' } });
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

// ---------------------------------------------------------------- V8-1A tcp_framing and http_routes

const MARKER = 'SYNTHETIC-V8-BODY-MARKER';

async function managerFixture(options: ConstructorParameters<typeof CallbackManager>[0] = {}) {
  const local = localBackend();
  const backend = new CountingCallbackBackend(local);
  const manager = trackedCallbackManager(temp, { config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, allowRespond: true, backend, ...options });
  const dir = realTempDir(temp, 'v8-p1-');
  const bind = (sessionID = 's') => ({ run: 'r', challengeId: 'c', sessionID, callbacksDir: join(dir, sessionID) });
  const create = (args: Record<string, unknown>, sessionID = 's') => manager.create(bind(sessionID), args) as Promise<{ channel: string; url: string; port: number }>;
  const poll = (channel: string, sessionID = 's') => manager.poll(bind(sessionID), { channel, limit: 50 }, new AbortController().signal) as Promise<any>;
  return { manager, backend, local, create, poll };
}
const refusalOf = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a refusal'); }, e => e as CallbackRefused);

// ---- TCP client collecting everything the channel writes ----
async function client(port: number, allowHalfOpen = false) {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen });
  temp.register(() => { socket.destroy(); });
  socket.on('error', () => {});
  let text = '', ended = false;
  socket.on('data', c => { text += c.toString('latin1'); });
  socket.on('end', () => { ended = true; });
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  return { socket, text: () => text, ended: () => ended, seen: (expected: string) => vi.waitFor(() => expect(text).toBe(expected), { timeout: 3000, interval: 5 }) };
}
async function firstEvent(backend: CallbackBackend, token: string): Promise<RawCallbackEvent> {
  const polled = await backend.pollChannel({ token, cursor: 0, limit: 1, waitMs: 8000, signal: new AbortController().signal });
  expect(polled.events).toHaveLength(1);
  return polled.events[0]!;
}
async function tcpChannel(responses: string[], framing: Record<string, unknown> | undefined) {
  const { create, local, manager } = await managerFixture();
  const created = await create({ protocol: 'tcp', responses: responses.map(b64), ...(framing ? { tcp_framing: framing } : {}) });
  const token = channelToken(manager, created.channel);
  return { port: created.port, event: () => firstEvent(local, token) };
}

describe('V8-1A tcp_framing: framing behaviour', () => {
  it.each([['omitted', undefined], ['empty object (default chunk)', {}], ['explicit chunk', { mode: 'chunk' }]])('%s keeps one reply per received chunk', async (_name, framing) => {
    const { port, event } = await tcpChannel(['ONE', 'TWO'], framing);
    const c = await client(port);
    await sleep(30);
    expect(c.text()).toBe('');
    c.socket.write('a\nb\nc'); await c.seen('ONE');
    c.socket.write('b'); await c.seen('ONETWO');
    c.socket.write('c'); await sleep(30);
    c.socket.end();
    expect(await event()).toMatchObject({ closeReason: 'peer_end', responsesQueued: 2, bodyTruncated: false });
    expect(c.text()).toBe('ONETWO');
  });

  it('delimiter: a delimiter split over chunks answers once, merged frames answer once each', async () => {
    const { port, event } = await tcpChannel(['1', '2', '3'], { mode: 'delimiter', delimiter_base64: b64('\r\n') });
    const c = await client(port);
    c.socket.setNoDelay(true);
    c.socket.write('A\r'); await sleep(60);
    expect(c.text()).toBe('');
    c.socket.write('\nB\r\nC'); await c.seen('12');
    c.socket.write('tail\r\n'); await c.seen('123');
    c.socket.end('more\r\nmore\r\n');
    const got = await event();
    expect(got).toMatchObject({ closeReason: 'peer_end', responsesQueued: 3, bodyTruncated: false });
    expect(got.body.toString()).toBe('A\r\nB\r\nCtail\r\nmore\r\nmore\r\n');
  });

  it('delimiter: consumed bytes are never matched again, and one chunk cannot write past the reply table', async () => {
    const overlap = await tcpChannel(['1', '2', '3'], { mode: 'delimiter', delimiter_base64: b64('aa') });
    const c = await client(overlap.port);
    c.socket.setNoDelay(true);
    c.socket.write('aaa'); await c.seen('1');
    c.socket.write('a'); await c.seen('12');
    c.socket.write('a'); await sleep(40);
    c.socket.end();
    expect(await overlap.event()).toMatchObject({ responsesQueued: 2 });

    const merged = await tcpChannel(['1', '2'], { mode: 'delimiter', delimiter_base64: b64('\n') });
    const d = await client(merged.port);
    d.socket.end('\n'.repeat(5000));
    expect(await merged.event()).toMatchObject({ closeReason: 'peer_end', responsesQueued: 2 });
  });

  it('delimiter never seen: settles at 64 KiB with size_limit, keeps the first 64 KiB and answers nothing', async () => {
    const { port, event } = await tcpChannel(['1'], { mode: 'delimiter', delimiter_base64: b64('\0') });
    const c = await client(port);
    c.socket.write(Buffer.alloc(MAX_EVENT_BYTES + 4096, 0x41));
    const got = await event();
    expect(got).toMatchObject({ closeReason: 'size_limit', responsesQueued: 0, bodyTruncated: true });
    expect(got.body.length).toBe(MAX_EVENT_BYTES);
    expect(c.text()).toBe('');
  });

  it('byte_count: answers per consumed frame_bytes across split and merged chunks', async () => {
    const { port, event } = await tcpChannel(['1', '2', '3'], { mode: 'byte_count', frame_bytes: 4 });
    const c = await client(port);
    c.socket.setNoDelay(true);
    c.socket.write('abc'); await sleep(40);
    expect(c.text()).toBe('');
    c.socket.write('def'); await c.seen('1');
    c.socket.write('ghij'); await c.seen('12');
    c.socket.end('kl' + 'x'.repeat(100));
    expect(await event()).toMatchObject({ closeReason: 'peer_end', responsesQueued: 3 });
  });

  it('send_first_on_connect writes responses[0] before any data; later frames take the rest', async () => {
    const { port, event } = await tcpChannel(['HELLO', 'NEXT'], { mode: 'delimiter', delimiter_base64: b64('\n'), send_first_on_connect: true });
    const c = await client(port);
    await c.seen('HELLO');
    c.socket.write('x\n'); await c.seen('HELLONEXT');
    c.socket.end();
    expect(await event()).toMatchObject({ closeReason: 'peer_end', responsesQueued: 2 });

    const silent = await tcpChannel(['HELLO', 'NEXT'], { send_first_on_connect: true });
    const d = await client(silent.port);
    await d.seen('HELLO');
    d.socket.end();
    const got = await silent.event();
    expect(got).toMatchObject({ closeReason: 'peer_end', responsesQueued: 1 });
    expect(got.body.length).toBe(0);
  });

  it('close_after_last half-closes only after the last reply and still captures what the peer sends', async () => {
    for (const [responses, framing, greeting] of [
      [['1', '2'], { close_after_last: true }, ''],
      [['1'], { send_first_on_connect: true, close_after_last: true }, '1']
    ] as const) {
      const { port, event } = await tcpChannel([...responses], framing);
      const c = await client(port, true);
      await c.seen(greeting);
      let sent = '';
      if (!greeting) {
        c.socket.write('a'); await c.seen('1');
        await sleep(40);
        expect(c.ended()).toBe(false);
        c.socket.write('b'); await c.seen('12');
        sent = 'ab';
      }
      await vi.waitFor(() => expect(c.ended()).toBe(true), { timeout: 3000 });
      c.socket.write('late'); await sleep(40);
      c.socket.end('-tail');
      const got = await event();
      expect(got).toMatchObject({ closeReason: 'peer_end', responsesQueued: responses.length, bodyTruncated: false });
      expect(got.body.toString()).toBe(`${sent}late-tail`);
    }
    // Without the flag the write side stays open after the last reply.
    const open = await tcpChannel(['1'], {});
    const d = await client(open.port, true);
    d.socket.write('a'); await d.seen('1');
    await sleep(60);
    expect(d.ended()).toBe(false);
    d.socket.end();
    await open.event();
  });

  it('a half-closed but silent connection still settles by the idle timeout', async () => {
    const { port, event } = await tcpChannel(['1'], { close_after_last: true });
    const c = await client(port, true);
    c.socket.write('a'); await c.seen('1');
    const got = await event();
    expect(got).toMatchObject({ closeReason: 'timeout', responsesQueued: 1, bodyTruncated: false, totalBytesReceived: 1 });
    expect(got.body.toString()).toBe('a');
  }, 12_000);
});

describe('V8-1A tcp_framing and http_routes: refusals before any reservation', () => {
  const tcp = (tcp_framing: unknown, extra: Record<string, unknown> = {}) => ({ protocol: 'tcp', responses: [b64('R')], tcp_framing, ...extra });
  const routes = (http_routes: unknown, extra: Record<string, unknown> = {}) => ({ protocol: 'http', http_routes, ...extra });
  const route = (path: unknown, extra: Record<string, unknown> = {}) => ({ path, body_base64: b64('A'), ...extra });
  class Exotic { mode = 'chunk'; }
  class ExoticRoute { path = '/a'; body_base64 = b64('A'); }
  const malformed: Array<[string, Record<string, unknown>]> = [
    ['tcp_framing on http', { protocol: 'http', tcp_framing: {} }],
    ['tcp_framing with the default protocol', { tcp_framing: {} }],
    ['tcp_framing without responses', { protocol: 'tcp', tcp_framing: {} }],
    ['framing null', tcp(null)],
    ['framing array', tcp([])],
    ['framing string', tcp('chunk')],
    ['framing with a foreign prototype', tcp(new Exotic())],
    ['framing unknown key', tcp({ mode: 'chunk', script: 'x' })],
    ['framing unknown mode', tcp({ mode: 'regex' })],
    ['framing null mode', tcp({ mode: null })],
    ['delimiter missing', tcp({ mode: 'delimiter' })],
    ['delimiter empty', tcp({ mode: 'delimiter', delimiter_base64: '' })],
    ['delimiter 17 bytes', tcp({ mode: 'delimiter', delimiter_base64: b64('x'.repeat(17)) })],
    ['delimiter over 24 characters', tcp({ mode: 'delimiter', delimiter_base64: b64('x'.repeat(30)) })],
    ['delimiter unpadded', tcp({ mode: 'delimiter', delimiter_base64: 'Cg' })],
    ['delimiter non-zero fill bits', tcp({ mode: 'delimiter', delimiter_base64: 'Ch==' })],
    ['delimiter url alphabet', tcp({ mode: 'delimiter', delimiter_base64: '-_-_' })],
    ['delimiter not a string', tcp({ mode: 'delimiter', delimiter_base64: 10 })],
    ['delimiter in default mode', tcp({ delimiter_base64: 'Cg==' })],
    ['delimiter in byte_count', tcp({ mode: 'byte_count', frame_bytes: 4, delimiter_base64: 'Cg==' })],
    ['frame_bytes missing', tcp({ mode: 'byte_count' })],
    ...[0, -1, 1.5, 8193, Number.NaN, '4'].map((n): [string, Record<string, unknown>] => [`frame_bytes ${String(n)}`, tcp({ mode: 'byte_count', frame_bytes: n })]),
    ['frame_bytes in chunk', tcp({ mode: 'chunk', frame_bytes: 4 })],
    ['frame_bytes in delimiter', tcp({ mode: 'delimiter', delimiter_base64: 'Cg==', frame_bytes: 4 })],
    ['send_first_on_connect not boolean', tcp({ send_first_on_connect: 1 })],
    ['close_after_last not boolean', tcp({ close_after_last: 'true' })],
    ['routes and http_response', routes([route('/a')], { http_response: { body_base64: b64('A') } })],
    ['routes on tcp', routes([route('/a')], { protocol: 'tcp' })],
    ['routes null', routes(null)],
    ['routes object', routes({ '/a': b64('A') })],
    ['routes empty', routes([])],
    ['nine routes', routes(Array.from({ length: MAX_STATIC_HTTP_ROUTES + 1 }, (_, i) => route(`/${i}`)))],
    ['route null', routes([null])],
    ['route array', routes([[]])],
    ['route with a foreign prototype', routes([new ExoticRoute()])],
    ['route unknown key headers', routes([route('/a', { headers: { location: '/' } })])],
    ['route unknown key body_path', routes([route('/a', { body_path: 'work/x' })])],
    ['route missing path', routes([{ body_base64: b64('A') }])],
    ['route missing body', routes([{ path: '/a' }])],
    ...['', 'a', 5, '//', '/a//b', '/.', '/..', '/a/../b', '/a/./b', '/a/..', '/a?b', '/a#b', '/a b', '/%61', '/a\\b', '/a\n', '/é', `/${'a'.repeat(128)}`]
      .map((p): [string, Record<string, unknown>] => [`route path ${JSON.stringify(p).slice(0, 24)}`, routes([route(p)])]),
    ['duplicate path', routes([route('/a'), route('/b'), route('/a')])],
    ['redirect status', routes([route('/a', { status: 302 })])],
    ['status string', routes([route('/a', { status: '200' })])],
    ['content type CRLF', routes([route('/a', { content_type: 'text/html\r\nx: y' })])],
    ['body not canonical', routes([{ path: '/a', body_base64: 'QR==' }])],
    ['single body over 64 KiB', routes([{ path: '/a', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES + 1)) }])],
    ['bodies over 64 KiB in total', routes([{ path: '/a', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES / 2)) }, { path: '/b', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES / 2 + 1)) }])],
    ['unknown top-level key', { protocol: 'http', routes: [] }]
  ];

  it('CallbackManager refuses every malformed shape with `argument`, at zero quota cost', async () => {
    const { manager, backend, create } = await managerFixture({ maxActivePerSession: 1 });
    for (const [name, args] of malformed) {
      const error = await refusalOf(create(args));
      expect(error, name).toBeInstanceOf(CallbackRefused);
      expect(error.code, name).toBe('argument');
    }
    expect(backend.creates).toBe(0);
    expect(manager.snapshot().channels).toEqual([]);
    // The only session slot is still free; the accepted boundary values take it and free it again.
    for (const [session, args] of Object.entries({
      a: tcp({ mode: 'delimiter', delimiter_base64: b64('x'.repeat(16)) }), b: tcp({ mode: 'byte_count', frame_bytes: 8192 }), c: tcp({ mode: 'byte_count', frame_bytes: 1 }),
      d: routes([route(`/${'a'.repeat(127)}`)]), e: routes([route('/...'), route('/.a'), route('/a/'), route('/~_-')]),
      f: routes([{ path: '/a', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES / 2)) }, { path: '/b', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES / 2)) }, { path: '/empty', body_base64: '' }])
    })) await expect(create(args, session), session).resolves.toHaveProperty('channel');
  });

  it('keeps the refusal order: service state, keys and protocol, static HTTP switch, arguments, label, then quota', async () => {
    const code = async (options: ConstructorParameters<typeof CallbackManager>[0], args: Record<string, unknown>) => (await refusalOf((await managerFixture(options)).create(args))).code;
    expect(await code({ config: { policy: 'disabled' } }, tcp(null))).toBe('callback unconfigured');
    expect(await code({ config: { policy: 'prohibited' } }, routes(null))).toBe('callback prohibited');
    expect(await code({ allowHttpStatic: false }, { ...routes([]), extra: 1 })).toBe('argument');
    expect(await code({ allowHttpStatic: false }, routes([], { protocol: 'udp' }))).toBe('argument');
    for (const options of [{ allowHttpStatic: false }, { deploymentMode: undefined }, { deploymentMode: 'remote-competition' as const },
      { config: { policy: 'allowed' as const, backend: 'remote-http-oast' as const, endpointUrl: 'http://127.0.0.1:9' } }]) {
      expect(await code(options, routes([route('/a')], { http_response: {}, protocol: 'tcp' }))).toBe('callback http static disabled');
    }
    const full = await managerFixture({ maxActivePerSession: 1 });
    await full.create({ protocol: 'http' });
    expect((await refusalOf(full.create(tcp({ mode: 'x' })))).code).toBe('argument');
    expect((await refusalOf(full.create(tcp({}, { label: 'x'.repeat(121) })))).code).toBe('argument');
    expect((await refusalOf(full.create(tcp({})))).code).toBe('callback session active limit');
    expect(full.backend.creates).toBe(1);
  });

  it('backends refuse framing or routes they cannot host; the remote endpoint is never contacted', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const remote = new RemoteHttpOastBackend({ endpointUrl: 'http://127.0.0.1:9' });
    const base = { run: 'r', challengeId: 'c', sessionID: 's' };
    const framing: TcpFraming = { mode: 'chunk', sendFirstOnConnect: false, closeAfterLast: false };
    const httpRoutes = [{ path: '/a', status: 200 as const, contentType: 'text/plain', body: Buffer.from('x') }];
    await expect(remote.createChannel({ ...base, protocol: 'tcp', responses: [Buffer.from('x')], tcpFraming: framing })).rejects.toMatchObject({ code: 'argument' });
    await expect(remote.createChannel({ ...base, protocol: 'http', httpRoutes })).rejects.toMatchObject({ code: 'callback backend' });
    expect(fetchSpy).not.toHaveBeenCalled();
    const local = localBackend();
    await expect(local.createChannel({ protocol: 'tcp', httpRoutes })).rejects.toMatchObject({ code: 'callback backend' });
    await expect(local.createChannel({ protocol: 'tcp', tcpFraming: framing })).rejects.toMatchObject({ code: 'callback backend' });
  });
});

describe('V8-1A http_routes: matching and serving', () => {
  const get = async (url: string, init?: RequestInit) => {
    const res = await fetch(url, { redirect: 'manual', ...init });
    return { status: res.status, headers: res.headers, body: await res.text() };
  };

  it('serves exact sub-paths with the default content type, nosniff and no redirect; a miss is an uncounted empty 404 that is still captured', async () => {
    const { create, poll, manager } = await managerFixture();
    const ch = await create({ protocol: 'http', http_routes: [
      { path: '/', body_base64: b64('root') },
      { path: '/a', body_base64: b64('A') },
      { path: '/a/b.js', content_type: 'text/javascript; charset=utf-8', body_base64: b64('B') },
      { path: '/gone', status: 404, content_type: 'text/plain', body_base64: b64('gone') }
    ] });
    for (const [path, status, type, body] of [
      ['', 200, 'application/octet-stream', 'root'], ['/', 200, 'application/octet-stream', 'root'], ['/?q=/a', 200, 'application/octet-stream', 'root'],
      ['/a', 200, 'application/octet-stream', 'A'], ['/a?x=1', 200, 'application/octet-stream', 'A'],
      ['/a/b.js', 200, 'text/javascript; charset=utf-8', 'B'], ['/gone', 404, 'text/plain', 'gone']
    ] as const) {
      const got = await get(`${ch.url}${path}`);
      expect({ status: got.status, type: got.headers.get('content-type'), body: got.body }, path).toEqual({ status, type, body });
      expect(got.headers.get('x-content-type-options')).toBe('nosniff');
      expect(got.headers.get('connection')).toBe('close');
      expect(got.headers.get('content-length')).toBe(String(body.length));
      expect(got.headers.get('location')).toBeNull();
    }
    expect(manager.snapshot().channels[0]!.staticServes).toBe(0); // merged on poll/close only
    expect(await poll(ch.channel)).toMatchObject({ totalEvents: 7 });
    expect(manager.snapshot().channels[0]!.staticServes).toBe(7);
    for (const miss of ['/b', '/A', '/a/', '/%61', '/a/b.js/c']) {
      const got = await get(`${ch.url}${miss}`, { method: 'POST', body: 'posted' });
      expect({ status: got.status, body: got.body, type: got.headers.get('content-type') }, miss).toEqual({ status: 404, body: '', type: null });
    }
    const polled = await poll(ch.channel);
    expect(polled.totalEvents).toBe(12);
    expect(polled.events.at(-1)).toMatchObject({ method: 'POST', bodyBytes: 6 });
    expect(polled.events.at(-1).path.endsWith('/a/b.js/c')).toBe(true);
    expect(manager.snapshot().channels[0]!.staticServes).toBe(7);
  });

  it('shares one allowance of 50 serves over all routes; misses never spend it', async () => {
    const { create, manager } = await managerFixture();
    const ch = await create({ protocol: 'http', http_routes: [{ path: '/a', body_base64: b64('A') }, { path: '/b', body_base64: b64('B') }] });
    for (let i = 0; i < 3; i++) expect((await get(`${ch.url}/miss`)).status).toBe(404);
    for (let i = 0; i < MAX_STATIC_HTTP_SERVES_PER_CHANNEL; i++) expect(await get(`${ch.url}/${i % 2 ? 'a' : 'b'}`)).toMatchObject({ status: 200, body: i % 2 ? 'A' : 'B' });
    for (const path of ['/a', '/b']) expect(await get(`${ch.url}${path}`)).toMatchObject({ status: 404, body: '' });
    await manager.closeSession('s');
    expect(manager.snapshot().channels[0]).toMatchObject({ open: false, staticServes: MAX_STATIC_HTTP_SERVES_PER_CHANNEL, totalEvents: 55 });
  });

  it('releases route bodies on close and answers 404 afterwards', async () => {
    const backend = localBackend();
    const ch = await backend.createChannel({ protocol: 'http', httpRoutes: [{ path: '/a', status: 200, contentType: 'text/plain', body: Buffer.from(MARKER) }] });
    const state = (backend as unknown as { allChannels: Map<string, { httpRoutes?: unknown }> }).allChannels.get(ch.token)!;
    expect(state.httpRoutes).toBeDefined();
    expect((await get(`${ch.url}/a`)).body).toBe(MARKER);
    await backend.closeChannel(ch.token);
    expect(state.httpRoutes).toBeUndefined();
    expect(await get(`${ch.url}/a`)).toMatchObject({ status: 404, body: '' });
  });
});

// ---- ControlService fixture (real tool path) ----
async function controlFixture(options: { budget?: Record<string, unknown>; deployment?: unknown } = {}) {
  const backend = new CountingCallbackBackend(localBackend());
  const { service, dispatch, exec: run } = await createControlFixture(temp, {
    runId: 'run-v8', store: false,
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, allowHttpBatch: true, ...options.budget } as never,
    deployment: options.deployment ?? { mode: 'local-docker', callback: localAllowed },
    callbackBackend: backend, maxConcurrentSolversPerChallenge: 0
  });
  await dispatch('ds', 'domain-solver', 'web');
  const exec = (tool: string, args: Record<string, unknown>) => run('ds', tool, args);
  return { service, backend, exec };
}

describe('V8-1A host switches and the plugin entry', () => {
  const framed = { protocol: 'tcp', responses: [b64(MARKER)], tcp_framing: { mode: 'delimiter', delimiter_base64: 'Cg==' } };
  const routed = { protocol: 'http', http_routes: [{ path: '/a', body_base64: b64(MARKER) }] };

  it('ControlService refuses framing without allowCallbackRespond and routes without every static HTTP condition, before the manager', async () => {
    const http = { allowCallbackHttpStatic: true }, remoteMode = { mode: 'remote-competition', route: 'vpn', callback: { ...localAllowed, advertiseHost: '192.0.2.10' } };
    const cases: Array<[string, Parameters<typeof controlFixture>[0], Record<string, unknown>[], string]> = [
      ['respond off', { budget: http }, [framed, { protocol: 'tcp', tcp_framing: {} }, { protocol: 'http', tcp_framing: null }, { protocol: 'tcp', responses: [b64('R')] }], 'callback respond disabled'],
      ['static off', { budget: { allowCallbackRespond: true } }, [routed, { ...routed, http_response: { body_base64: '' } }, { protocol: 'tcp', http_routes: null }], 'callback http static disabled'],
      ['mode omitted', { budget: http, deployment: { callback: localAllowed } }, [routed], 'callback http static disabled'],
      ['remote-competition', { budget: http, deployment: remoteMode }, [routed], 'callback http static disabled'],
      ['callback prohibited', { budget: http, deployment: { mode: 'local-docker', callback: { policy: 'prohibited' } } }, [routed], 'callback http static disabled'],
      ['remote endpoint', { budget: http, deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://127.0.0.1:9' } } }, [routed], 'callback http static disabled']
    ];
    for (const [name, options, calls, code] of cases) {
      const { service, backend, exec } = await controlFixture({ ...options, budget: { ...options!.budget, callbackMaxActivePerSession: 1 } });
      for (const args of calls) {
        const error = await exec('callback.create', args).then(() => undefined, e => e as Error);
        expect(error?.message, name).toBe(`denied: ${code}`);
      }
      expect(backend.creates, name).toBe(0);
      expect(service.callbackSnapshot().channels, name).toEqual([]);
      expect(JSON.stringify(service.audit), name).not.toContain(b64(MARKER));
      // Nothing reserved the only slot.
      if (name === 'respond off' || name === 'static off') await expect(exec('callback.create', { protocol: 'http' }), name).resolves.toMatchObject({ protocol: 'http' });
    }
  });

  it('the extension passes both new arguments to the host and refuses unknown nested keys and out-of-range values without contacting it', async () => {
    const { service, backend } = await controlFixture({ budget: { allowCallbackRespond: true, allowCallbackHttpStatic: true } });
    const seen: string[] = [];
    const rpc = await startControlRpc(async (sessionID, operation, input, signal) => { if (operation === 'tool.before' || operation === 'tool.execute') seen.push(operation); return service.handle(sessionID, operation, input, signal); });
    temp.register(() => rpc.close());
    const h = await createExtensionHarness(temp, { controlUrl: rpc.url, controlToken: rpc.token, tools: ['callback.create'] });
    await h.start('ds', 'domain-solver'); h.assistant('ds', 'msg_a1');
    expect(schemaKeys('callback.create')).toEqual(['http_response', 'http_routes', 'label', 'protocol', 'responses', 'tcp_framing']);
    let seq = 0;
    const call = async (args: Record<string, unknown>) => {
      const out = await h.callTool('ds', 'ctf_callback_create', `p-${++seq}`, structuredClone(args));
      if (out.isError) throw new Error(out.text);
      return JSON.parse(out.text) as { url: string; port: number };
    };
    const tcp = await call(framed);
    const c = await client(tcp.port);
    c.socket.write('x\n'); await c.seen(MARKER);
    expect(await (await fetch(`${(await call(routed)).url}/a`)).text()).toBe(MARKER);
    const before = seen.length;
    for (const args of [
      { ...framed, tcp_framing: { mode: 'chunk', script: 'x' } }, { ...framed, tcp_framing: null }, { ...framed, tcp_framing: { mode: 'regex' } },
      { ...framed, tcp_framing: { mode: 'byte_count', frame_bytes: 8193 } }, { ...framed, tcp_framing: { mode: 'delimiter', delimiter_base64: 'A'.repeat(28) } },
      { protocol: 'http', http_routes: [] }, { protocol: 'http', http_routes: Array(9).fill(routed.http_routes[0]) },
      { protocol: 'http', http_routes: [{ path: '/a', body_base64: '', headers: {} }] }, { protocol: 'http', http_routes: [{ path: '/a', status: 302, body_base64: '' }] }
    ]) await expect(call(args), JSON.stringify(args).slice(0, 80)).rejects.toThrow('denied: argument');
    expect(seen).toHaveLength(before);
    // Mode-specific and path rules stay with the host.
    await expect(call({ ...framed, tcp_framing: { mode: 'delimiter' } })).rejects.toThrow('denied: argument');
    await expect(call({ protocol: 'http', http_routes: [{ path: '/../a', body_base64: '' }] })).rejects.toThrow('denied: argument');
    expect(seen.length).toBeGreaterThan(before);
    expect(backend.creates).toBe(2);
  });
});
