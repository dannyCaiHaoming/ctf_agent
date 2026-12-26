import { describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/pi-bridge', async importOriginal => ({
  ...await importOriginal<object>(),
  startManagedPi: fakeBridge.start
}));

import { classifyAdvertiseScope, isLoopbackHost, isWildcardBind, loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import {
  CallbackManager,
  CallbackRefused,
  classifyAdvertiseScope as reexportedClassify,
  isLoopbackHost as reexportedLoopback
} from '../../apps/launcher/src/callback-tools.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { fakeManagedPi } from './helpers/pi-launch-fixture.js';
import { RecordingCallbackBackend, createControlFixture, idleLaunchClient, realTempDir, writeLaunchProfile } from './helpers/http-and-callback-harness.js';

// Linux callback reachability design §2.2.2 / §2.3: advertise-scope classification, startup warning and persisted
// warnings. Synthetic data and reserved addresses only; no model, no container, no listener is opened.

const temp = useTempCleanup({ before: () => { fakeBridge.start.mockReset(); } });

const WILDCARD = ['0.0.0.0', '::', '::0', '[::]', '0:0:0:0:0:0:0:0', '0000::0000', '::0.0.0.0', ' :: '];
const LOOPBACK = ['127.0.0.1', '127.0.0.2', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:7f00:0001',
  'localhost', 'LOCALHOST.', 'sub.localhost', 'sub.localhost.', ' 127.0.0.1 '];
const ADDRESS = ['172.20.0.1', '192.0.2.10', 'cb.example.test', 'localhost.example.test', '::ffff:192.0.2.10', '::2'];

/** Records backend calls without a listener; channels advertise a reserved documentation address. */
const FakeBackend = class extends RecordingCallbackBackend { constructor() { super('192.0.2.10'); } };

const local = (extra: Record<string, unknown> = {}) => ({ policy: 'allowed' as const, backend: 'local-listener' as const, ...extra });
const staticArgs = { protocol: 'http', http_response: { status: 200, content_type: 'text/plain', body_base64: Buffer.from('synthetic').toString('base64') } };

describe('host advertise classification helpers', () => {
  it('classifies wildcard, loopback and address hosts consistently across helpers and the launcher re-exports', () => {
    for (const host of WILDCARD) {
      expect(isWildcardBind(host), host).toBe(true);
      expect(isLoopbackHost(host), host).toBe(false);
      expect(classifyAdvertiseScope(host), host).toBe('wildcard');
    }
    for (const host of LOOPBACK) {
      expect(isWildcardBind(host), host).toBe(false);
      expect(isLoopbackHost(host), host).toBe(true);
      expect(classifyAdvertiseScope(host), host).toBe('loopback');
    }
    for (const host of ADDRESS) {
      expect(isWildcardBind(host), host).toBe(false);
      expect(isLoopbackHost(host), host).toBe(false);
      expect(classifyAdvertiseScope(host), host).toBe('address');
    }
    expect(reexportedClassify).toBe(classifyAdvertiseScope);
    expect(reexportedLoopback).toBe(isLoopbackHost);
  });
});

describe('CallbackManager advertiseScope and warnings', () => {
  it('reports the configured scope for an available local listener only', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [local(), 'loopback'],
      [local({ bindHost: '127.0.0.1' }), 'loopback'],
      [local({ bindHost: '0.0.0.0' }), 'wildcard'],
      [local({ bindHost: '::' }), 'wildcard'],
      [local({ bindHost: '0.0.0.0', advertiseHost: '192.0.2.10' }), 'address'],
      [local({ bindHost: '172.20.0.1', advertiseHost: '172.20.0.1' }), 'address'],
      [local({ bindHost: '0.0.0.0', advertiseHost: 'localhost' }), 'loopback']
    ];
    for (const [config, scope] of cases) {
      const manager = new CallbackManager({ config: config as never, backend: new FakeBackend() });
      expect(manager.availability(), scope).toEqual({ status: 'available', returnPath: 'unknown', backend: 'local-listener', advertiseScope: scope, allowRespond: false, httpStatic: false });
      expect(manager.snapshot().advertiseScope, scope).toBe(scope);
    }
    for (const config of [{ policy: 'disabled' }, { policy: 'prohibited' }, { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://192.0.2.10:9' }]) {
      const manager = new CallbackManager({ config: config as never, backend: new FakeBackend(), deploymentMode: 'local-docker' });
      expect(manager.availability()).not.toHaveProperty('advertiseScope');
      expect(manager.snapshot()).not.toHaveProperty('advertiseScope');
      expect(manager.snapshot().warnings).toEqual([]);
    }
  });

  it('warns only for an effective local-docker run with a loopback advertise host', () => {
    const warn = (options: ConstructorParameters<typeof CallbackManager>[0]) => new CallbackManager({ backend: new FakeBackend(), ...options }).snapshot().warnings;
    expect(warn({ config: local(), effectiveDeploymentMode: 'local-docker' })).toEqual(['callback_advertise_loopback']);
    expect(warn({ config: local({ bindHost: '127.0.0.1' }), deploymentMode: 'local-docker' })).toEqual(['callback_advertise_loopback']);
    expect(warn({ config: local({ advertiseHost: '::ffff:127.0.0.1' }), effectiveDeploymentMode: 'local-docker' })).toEqual(['callback_advertise_loopback']);
    expect(warn({ config: local(), effectiveDeploymentMode: 'remote-competition' })).toEqual([]);
    expect(warn({ config: local({ bindHost: '172.20.0.1', advertiseHost: '172.20.0.1' }), effectiveDeploymentMode: 'local-docker' })).toEqual([]);
    expect(warn({ config: local({ bindHost: '0.0.0.0' }), effectiveDeploymentMode: 'local-docker' })).toEqual([]);
    expect(warn({ config: local() })).toEqual([]);
  });

  it('refuses http_response for an implicit mode before any reservation or backend call, even with an effective local-docker mode', async () => {
    const dir = realTempDir(temp, 'linux-cb-mgr-');
    const backend = new FakeBackend();
    const manager = new CallbackManager({ config: local(), backend, allowHttpStatic: true, effectiveDeploymentMode: 'local-docker', maxActivePerSession: 1 });
    temp.register(() => manager.closeAll());
    const bind = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: join(dir, 's') };
    for (let i = 0; i < 3; i++) {
      const error = await manager.create(bind, staticArgs).then(() => undefined, e => e as CallbackRefused);
      expect(error).toBeInstanceOf(CallbackRefused);
      expect(error!.code).toBe('callback http static disabled');
    }
    expect(backend.creates).toEqual([]);
    expect(manager.snapshot()).toMatchObject({ httpStatic: false, channels: [], warnings: ['callback_advertise_loopback'] });
    // No reservation leaked: with a session cap of 1 a plain channel still fits.
    await expect(manager.create(bind, { protocol: 'http' })).resolves.toMatchObject({ protocol: 'http' });
  });
});

async function linuxControl(deployment: unknown, budget: Record<string, unknown> = {}, backend = new FakeBackend()) {
  const { service, dispatch: bindChild, exec } = await createControlFixture(temp, {
    runId: 'run-linux-cb', statement: true, store: { redactions: [] }, redactions: [],
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, ...budget } as never,
    deployment, callbackBackend: backend, maxConcurrentSolversPerChallenge: 0
  });
  return { service, bindChild, exec, backend };
}

const HEADER = '[CTF investigation context]\n';

describe('ControlService read entries', () => {
  it('shows advertiseScope through progress.read, challenge.list and the Coordinator intake summary', async () => {
    for (const [callback, scope] of [
      [local({ bindHost: '127.0.0.1' }), 'loopback'],
      [local({ bindHost: '0.0.0.0', advertiseHost: '192.0.2.10' }), 'address'],
      [local({ bindHost: '172.20.0.1', advertiseHost: '172.20.0.1', returnPath: 'verified' }), 'address']
    ] as const) {
      const { service, bindChild, exec } = await linuxControl({ mode: 'local-docker', callback });
      const digest = await exec('root', 'progress.read', { limit: 5 }) as { callback: Record<string, unknown> };
      expect(digest.callback).toMatchObject({ status: 'available', backend: 'local-listener', advertiseScope: scope });
      await bindChild('in', 'intake');
      const listed = await exec('in', 'challenge.list') as { callback: Record<string, unknown> };
      expect(listed.callback).toEqual(digest.callback);
      const prepared = await service.handle('root', 'context.prepare', { placement: 'chat.message', messageID: 'm1' }) as { text: string };
      expect(prepared.text.startsWith(HEADER)).toBe(true);
      const projection = JSON.parse(prepared.text.slice(HEADER.length)) as { intake: { callback: Record<string, unknown> } };
      expect(projection.intake.callback).toEqual(digest.callback);
      expect(service.callbackSnapshot().warnings).toEqual(scope === 'loopback' ? ['callback_advertise_loopback'] : []);
    }
    for (const callback of [{ policy: 'disabled' }, { policy: 'prohibited' }, { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://192.0.2.10:9' }]) {
      const { service, exec } = await linuxControl({ mode: 'local-docker', callback });
      const digest = await exec('root', 'progress.read', { limit: 5 }) as { callback: Record<string, unknown> };
      expect(digest.callback).not.toHaveProperty('advertiseScope');
      expect(service.callbackSnapshot().warnings).toEqual([]);
    }
  });

  it('keeps http_response fail-closed for an implicit mode while the effective local-docker mode still drives the warning', async () => {
    for (const deployment of [{ callback: local({ bindHost: '127.0.0.1' }) }, undefined]) {
      const { service, bindChild, exec, backend } = await linuxControl(deployment, { allowCallbackHttpStatic: true, callbackMaxActivePerSession: 1 });
      await bindChild('ds', 'domain-solver', 'web');
      for (let i = 0; i < 2; i++) await expect(exec('ds', 'callback.create', staticArgs)).rejects.toThrow('denied: callback http static disabled');
      expect(backend.creates).toEqual([]);
      expect(service.callbackSnapshot().httpStatic).toBe(false);
      expect(service.callbackSnapshot().warnings).toEqual(deployment ? ['callback_advertise_loopback'] : []);
    }
  });
});

describe('launch() startup warning and persisted warnings', () => {
  function writeCase(name: string, budget: Record<string, unknown>, deployment: unknown) {
    return writeLaunchProfile(temp, realTempDir(temp, `linux-cb-launch-${name}-`), {
      profileId: name,
      challenges: [{ id: 'web', statement: 'synthetic statement' }],
      budget: { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 2, maxObservableTokens: 10000, ...budget },
      os: 'linux',
      deployment
    });
  }
  const idleClient = idleLaunchClient;

  it.each([
    ['loopback', { bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' }, 'loopback', ['callback_advertise_loopback']],
    ['address', { bindHost: '192.0.2.10', advertiseHost: '192.0.2.10' }, 'address', []]
  ] as const)('local-docker %s', async (name, hosts, scope, warnings) => {
    const cfg = writeCase(name, {}, { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', ...hosts } });
    fakeBridge.start.mockImplementation(async () => fakeManagedPi(idleClient(), { version: 'fake-1' }));
    const res = await launch({ allowHostJobs: true, profile: cfg.profile, runsRoot: cfg.runsRoot, runId: 'r1', deadlineMs: 8000 });
    expect(res.status).toBe('completed');
    const run = JSON.parse(await readFile(join(cfg.runsRoot, 'r1', 'state', 'run.json'), 'utf8'));
    const evidence = JSON.parse(await readFile(join(cfg.runsRoot, 'r1', 'evidence', 'callbacks.json'), 'utf8'));
    const startup = run.timeline.filter((e: { event: string }) => e.event === 'startup_warning');
    if (warnings.length) {
      expect(startup).toEqual([expect.objectContaining({ event: 'startup_warning', detail: { warnings } })]);
      const starts = run.timeline.map((e: { event: string }) => e.event);
      expect(starts.indexOf('startup_warning')).toBeLessThan(starts.indexOf('root_bound'));
    } else {
      expect(startup).toEqual([]);
    }
    expect(run.warnings).toEqual(warnings);
    expect(evidence.warnings).toEqual(warnings);
    expect(evidence.advertiseScope).toBe(scope);
  });

  it('keeps warnings an empty array when callbacks are disabled', async () => {
    const cfg = writeCase('disabled', {}, { mode: 'local-docker', callback: { policy: 'disabled' } });
    fakeBridge.start.mockImplementation(async () => fakeManagedPi(idleClient(), { version: 'fake-1' }));
    const res = await launch({ allowHostJobs: true, profile: cfg.profile, runsRoot: cfg.runsRoot, runId: 'r1', deadlineMs: 8000 });
    expect(res.status).toBe('completed');
    const run = JSON.parse(await readFile(join(cfg.runsRoot, 'r1', 'state', 'run.json'), 'utf8'));
    const evidence = JSON.parse(await readFile(join(cfg.runsRoot, 'r1', 'evidence', 'callbacks.json'), 'utf8'));
    expect(run.warnings).toEqual([]);
    expect(evidence.warnings).toEqual([]);
    expect(evidence).not.toHaveProperty('advertiseScope');
  });

  it('refuses an http static opt-in without an explicit deployment mode before starting the engine', async () => {
    const cfg = writeCase('implicit', { allowCallbackHttpStatic: true }, undefined);
    const err = await launch({ allowHostJobs: true, profile: cfg.profile, runsRoot: cfg.runsRoot, runId: 'r1', deadlineMs: 2000 }).then(() => undefined, e => e as Error);
    expect(err?.message).toMatch(/^blocked_configuration: budget\.allowCallbackHttpStatic requires an explicit deployment\.mode local-docker/);
    expect(fakeBridge.start).not.toHaveBeenCalled();
  });

  it('loadReleaseProfile rejects a wildcard advertise host and a wildcard bind without an explicit advertise host', async () => {
    for (const callback of [
      { bindHost: '0.0.0.0', advertiseHost: '::' },
      { bindHost: '0.0.0.0', advertiseHost: '0:0:0:0:0:0:0:0' },
      { bindHost: '0.0.0.0', advertiseHost: '::0.0.0.0' },
      { bindHost: '0.0.0.0', advertiseHost: '[0000::0000]' },
      { bindHost: '0.0.0.0' },
      { bindHost: '0000::0000' },
      { bindHost: '::0.0.0.0' }
    ]) {
      const cfg = writeCase('wildcard', {}, { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', ...callback } });
      await expect(loadReleaseProfile(cfg.profile), JSON.stringify(callback)).rejects.toThrow(/invalid deployment\.callback\.advertiseHost/);
    }
  });
});
