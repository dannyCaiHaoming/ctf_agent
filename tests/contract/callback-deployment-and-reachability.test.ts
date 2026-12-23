import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({
  ...await importOriginal<object>(),
  startManagedOpenCode: fakeBridge.start
}));

import { loadReleaseProfile, isBlockedPublicOastHost } from '../../apps/cli/src/composition/releaseProfile.js';
import { loadChallengeList } from '../../apps/launcher/src/challenges.js';
import { digest } from '../../apps/launcher/src/investigation-context.js';
import { prepareRun } from '../../apps/launcher/src/run-prep.js';
import { CookieJar, createHttpTools } from '../../apps/launcher/src/http-tools.js';
import { launch } from '../../apps/launcher/src/launch.js';
import {
  CALLBACK_UNTRUSTED_NOTICE,
  CallbackManager,
  MAX_CALLBACKS_PER_SESSION,
  MAX_EVENT_BYTES,
  MAX_EVENTS_PER_CHANNEL,
  MAX_STATIC_HTTP_ROUTES,
  MAX_STATIC_HTTP_SERVES_PER_CHANNEL
} from '../../apps/launcher/src/callback-tools.js';
import { createPluginHarness, hostPluginOptions, schemaKeys } from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import {
  RecordingCallbackBackend, createControlFixture, freePort, hasOpenssl, listenHttp, listenHttps, postControl, realTempDir, selfSignedTls,
  solverLaunchClient, writeLaunchProfile, type ChallengeSpec, type TlsMaterial
} from './helpers/http-and-callback-harness.js';

// Callback deployment profiles and their projection (V17-P3): the dual-mode deployment, launch guardrails, HTTP scope and the
// tier-1 passive callback tools, plus the CAP-1 callback capability truth of the capability enhancement design v1
// (docs/superpowers/specs/2026-12-13-design-v1-autonomous-solving-capability-enhancement.md). Synthetic data, loopback listeners
// and reserved addresses only; no model, no container. A fixture pass proves the engineering chain, not real model behaviour.

const CONTROL_SECRET = 'synthetic-control-secret-0123456789';
const OAST_SECRET = 'synthetic-oast-bearer-token-9876543210';

let tlsDir: string | undefined;
let tlsMaterial: TlsMaterial | undefined;

// The certificate is immutable read-only input generated once per file; every mutable resource is per case.
beforeAll(() => {
  if (!hasOpenssl) return;
  tlsDir = realpathSync(mkdtempSync(join(tmpdir(), 'dual-mode-cb-tls-')));
  tlsMaterial = selfSignedTls(tlsDir, 'IP:127.0.0.1,DNS:app.example.test,DNS:admin.example.test');
});
afterAll(() => { if (tlsDir) rmSync(tlsDir, { recursive: true, force: true }); });
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); fakeBridge.start.mockReset(); } });

const REACHABLE = { checkedAt: '2026-11-28T00:00:00.000Z', reachable: true, timeoutMs: 3000 };

/** Dual-mode ControlService: statement, ExperienceStore and the control secret redacted unless the case names its own. */
function dualControl(options: {
  challenges: ChallengeSpec[];
  deployment?: unknown;
  budget?: Record<string, number>;
  redactions?: string[];
  targetClock?: () => number;
  targetProbe?: (host: string, port: number, timeoutMs: number) => Promise<{ reachable: boolean; error?: string }>;
  maxConcurrentSolversPerChallenge?: number;
}) {
  return createControlFixture(temp, {
    runId: 'run-dual',
    statement: true,
    store: { redactions: options.redactions },
    redactions: options.redactions ?? [CONTROL_SECRET],
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, ...options.budget },
    challenges: options.challenges.map(c => ({ ...c, reachability: c.target ? REACHABLE : null })),
    deployment: options.deployment,
    targetClock: options.targetClock,
    targetProbe: options.targetProbe,
    maxConcurrentSolversPerChallenge: options.maxConcurrentSolversPerChallenge
  });
}

describe('deployment release profile & JSON schema validation', () => {
  it('accepts valid local-docker and remote-competition deployment configs and rejects invalid ones', async () => {
    const base = JSON.parse(await readFile('config/release-profile.m1-opencode.example.json', 'utf8'));
    const path = join(temp.tempDir('prof-'), 'profile.json');
    const load = async (deployment: unknown) => {
      await writeFile(path, JSON.stringify({ ...base, ...(deployment === undefined ? {} : { deployment }) }));
      return loadReleaseProfile(path);
    };

    await expect(load(undefined)).resolves.toBeDefined();
    await expect(load({ mode: 'local-docker', callback: { policy: 'disabled' } })).resolves.toMatchObject({ deployment: { mode: 'local-docker' } });
    await expect(load({ mode: 'local-docker', callback: { policy: 'prohibited' } })).resolves.toMatchObject({ deployment: { callback: { policy: 'prohibited' } } });
    await expect(load({
      mode: 'local-docker',
      callback: { policy: 'allowed', backend: 'local-listener', bindHost: '0.0.0.0', advertiseHost: '172.17.0.1', httpPort: 0, tcpPort: 0 }
    })).resolves.toBeDefined();
    await expect(load({
      mode: 'remote-competition',
      route: 'vpn',
      callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'https://oast.internal.example.test/api', tokenEnv: 'SYNTH_OAST_TOKEN', returnPath: 'unknown' }
    })).resolves.toBeDefined();

    // Blocked public OAST services
    for (const host of ['oast.pro', 'sub.oast.pro', 'abc.interact.sh', 'xyz.burpcollaborator.net', 'dnslog.cn', 'webhook.site']) {
      expect(isBlockedPublicOastHost(host)).toBe(true);
      await expect(load({
        mode: 'remote-competition',
        callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: `https://${host}` }
      })).rejects.toThrow(/public OAST/);
    }

    // Invalid combinations
    await expect(load({ mode: 'local-docker', route: 'public' })).rejects.toThrow(/route for local-docker/);
    await expect(load({ mode: 'local-docker', callback: { policy: 'disabled', backend: 'local-listener' } })).rejects.toThrow(/when policy is disabled/);
    await expect(load({ mode: 'local-docker', callback: { policy: 'prohibited', endpointUrl: 'https://oast.example.test' } })).rejects.toThrow(/when policy is prohibited/);
    await expect(load({ mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '0.0.0.0' } })).rejects.toThrow(/advertiseHost/);
    await expect(load({ mode: 'remote-competition', callback: { policy: 'allowed', backend: 'local-listener' } })).rejects.toThrow(/advertiseHost/);
    await expect(load({ mode: 'remote-competition', callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'https://oast.example.test', tokenEnv: 'lowercase_bad' } })).rejects.toThrow(/tokenEnv/);
    await expect(load({ mode: 'remote-competition', unknownKey: 1 })).rejects.toThrow(/unknown deployment field/);

    const schema = JSON.parse(await readFile('config/release-profile.schema.json', 'utf8'));
    expect(schema.properties.deployment.properties.mode.enum).toEqual(['local-docker', 'remote-competition']);
    expect(schema.properties.deployment.properties.callback.properties.policy.enum).toEqual(['disabled', 'prohibited', 'allowed']);
  });

  it('validates extraTargets, per-entry https tls, and multi-target run-prep reachability', async () => {
    const dir = temp.tempDir('ch-');
    const srv1 = await listenHttp(temp, (_q, r) => r.end('1'));
    const closedPort = await freePort();
    const listPath = join(dir, 'challenges.json');

    await writeFile(listPath, JSON.stringify({
      challenges: [{ id: 'bad1', extraTargets: [{ protocol: 'http', url: srv1.origin }], statement: 's' }]
    }));
    await expect(loadChallengeList(listPath)).rejects.toThrow(/primary target/);

    await writeFile(listPath, JSON.stringify({
      challenges: [{ id: 'bad2', target: { protocol: 'http', url: srv1.origin, tls: 'insecure' } }]
    }));
    await expect(loadChallengeList(listPath)).rejects.toThrow(/only accepts/);

    await writeFile(listPath, JSON.stringify({
      challenges: [{
        id: 'dup',
        target: { protocol: 'http', url: srv1.origin },
        extraTargets: [{ protocol: 'http', url: `${srv1.origin}/path` }]
      }]
    }));
    await expect(loadChallengeList(listPath)).rejects.toThrow(/duplicate target/);

    await writeFile(listPath, JSON.stringify({
      reachabilityTimeoutMs: 1000,
      challenges: [{
        id: 'multi-down',
        target: { protocol: 'http', url: srv1.origin },
        extraTargets: [{ protocol: 'http', url: `http://127.0.0.1:${closedPort}` }]
      }]
    }));
    await mkdir(join(dir, 'ws'));
    await mkdir(join(dir, 'ev'));
    await expect(prepareRun({ challengesPath: listPath, workspace: join(dir, 'ws'), evidence: join(dir, 'ev'), secrets: [] }))
      .rejects.toThrow(/unreachable.*multi-down/);
    const evidence = JSON.parse(await readFile(join(dir, 'ev', 'challenges.json'), 'utf8'));
    expect(evidence.rejected).toBe(true);
    expect(evidence.challenges[0].extraReachability[0].reachable).toBe(false);
    expect(await readdir(join(dir, 'ws'))).toEqual([]);
  });
});

describe('launch guardrails and remote-http-oast end-to-end wiring', () => {
  it('blocks unsafe remote-competition launches before OpenCode starts and scrubs callbackToken', async () => {
    const srv = await listenHttp(temp, (_q, r) => r.end('ok'));
    const makeCase = (name: string, deployment: unknown) => {
      const cfg = writeLaunchProfile(temp, realTempDir(temp, `launch-${name}-`), {
        profileId: name,
        challenges: [{ id: 'web', target: { protocol: 'http', url: srv.origin } }],
        budget: { wallClockMs: 5000, maxSteps: 5, maxToolJobs: 1, maxObservableTokens: 10000 },
        os: 'macos',
        deployment
      });
      return { profile: cfg.profile, runsRoot: cfg.runsRoot, runId: 'r1' };
    };

    const cases = [
      ['no-tool-image', { mode: 'remote-competition', route: 'public' }, /requires an isolated tool-image runner/],
      ['shared-origin', { mode: 'local-docker', sharedOriginBlocked: true }, /shared platform origin/],
      ['team-quota', { mode: 'local-docker', teamQuotaEnforced: false }, /team hard quota/],
      ['missing-token-env', { mode: 'local-docker', callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: srv.origin, tokenEnv: 'SYNTH_OAST_TOKEN' } }, /SYNTH_OAST_TOKEN/]
    ] as const;

    for (const [name, deployment, pattern] of cases) {
      const cfg = makeCase(name, deployment);
      const err = await launch({ ...cfg, allowHostJobs: true, deadlineMs: 2000 }).then(() => undefined, e => e as Error);
      expect(err?.message).toMatch(/^blocked_configuration: /);
      expect(err?.message).toMatch(pattern);
      expect(fakeBridge.start).not.toHaveBeenCalled();
      expect(await readdir(join(cfg.runsRoot, 'r1', 'workspace'))).toEqual([]);
      const rej = JSON.parse(await readFile(join(cfg.runsRoot, 'r1', 'evidence', 'run-prep-rejection.json'), 'utf8'));
      expect(rej.reason).toMatch(pattern);
    }

    // Fail closed: without a tool image, host-side jobs need the explicit opt-in even in local-docker mode.
    const hostCfg = makeCase('no-host-opt-in', { mode: 'local-docker' });
    const hostErr = await launch({ ...hostCfg, deadlineMs: 2000 }).then(() => undefined, e => e as Error);
    expect(hostErr?.message).toMatch(/^blocked_configuration: job isolation requires a tool image \(--tool-image\)/);
    expect(fakeBridge.start).not.toHaveBeenCalled();
    expect(await readdir(join(hostCfg.runsRoot, 'r1', 'workspace'))).toEqual([]);
    expect(JSON.parse(await readFile(join(hostCfg.runsRoot, 'r1', 'evidence', 'run-prep-rejection.json'), 'utf8')).reason).toMatch(/--allow-host-jobs/);
  });

  it('wires remote-http-oast token via env only, runs via launch(), redacts secret, and closes channels cleanly', async () => {
    const oastAuthSeen: string[] = [];
    const deletedTokens: string[] = [];
    let polledAfterClose = false;
    const oastStub = await listenHttp(temp, (req, res) => {
      oastAuthSeen.push(req.headers.authorization ?? '');
      if (req.method === 'POST' && req.url === '/channels') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'chan-tok-1', url: 'http://oast.example.test/chan-tok-1', host: 'oast.example.test', port: 80 }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/channels/chan-tok-1/events')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          events: [{
            id: 1,
            receivedAt: '2026-11-28T00:00:01.000Z',
            protocol: 'http',
            remoteAddress: '203.0.113.10',
            method: 'POST',
            path: `/chan-tok-1?leak=${OAST_SECRET}`,
            headers: { 'x-leak': OAST_SECRET },
            bodyBase64: Buffer.from(`flag{synthetic}-${OAST_SECRET}`).toString('base64')
          }],
          nextCursor: 1,
          totalEvents: 1,
          droppedEvents: 0,
          closed: false
        }));
        return;
      }
      if (req.method === 'DELETE' && req.url === '/channels/chan-tok-1') {
        deletedTokens.push('chan-tok-1');
        polledAfterClose = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ totalEvents: 1, droppedEvents: 0 }));
        return;
      }
      res.writeHead(404); res.end();
    });

    const target = await listenHttp(temp, (_q, r) => r.end('ok'));
    const { dir, profile } = writeLaunchProfile(temp, realTempDir(temp, 'launch-oast-e2e-'), {
      profileId: 'oast-e2e',
      challenges: [{ id: 'web', target: { protocol: 'http', url: target.origin } }],
      budget: { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 2, maxObservableTokens: 10000 },
      os: 'macos',
      deployment: {
        mode: 'local-docker',
        callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: oastStub.origin, tokenEnv: 'SYNTH_OAST_TOKEN', returnPath: 'unknown' }
      }
    });
    process.env.SYNTH_OAST_TOKEN = OAST_SECRET;
    temp.register(() => { delete process.env.SYNTH_OAST_TOKEN; });

    let capturedOpts!: { controlUrl: string; controlToken: string };
    const client = solverLaunchClient();
    fakeBridge.start.mockImplementation(async (opts: { config: unknown; environment?: Record<string, string> }) => {
      // Never inject OAST token into OpenCode process env.
      expect(JSON.stringify(opts.environment ?? {})).not.toContain(OAST_SECRET);
      capturedOpts = hostPluginOptions(opts.config);
      return { client, close: async () => {}, version: 'fake-1' };
    });

    let pollResult: Record<string, unknown> | undefined;
    const res = await launch({
      allowHostJobs: true,
      profile,
      runsRoot: join(dir, 'runs'),
      runId: 'r-oast',
      deadlineMs: 8000,
      onStarted: async ({ rootId }) => {
        const h = createPluginHarness({ ...capturedOpts, tools: ['challenge.list', 'callback.create', 'callback.poll'] });
        await h.context({ sessionID: rootId, agent: 'coordinator', model: { providerID: 'fake', id: 'model' }, maxTokens: 1000 });
        await postControl(capturedOpts, { sessionID: rootId, operation: 'tool.execute', input: { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'web' } } });
        await h.toolBefore({ sessionID: rootId, tool: 'task', callID: 'disp', input: { subagent_type: 'domain-solver' } });
        await h.prompt({ sessionID: 'solver', agent: 'domain-solver', messageID: 'u2' });

        const created = await postControl(capturedOpts, { sessionID: 'solver', operation: 'tool.execute', input: { tool: 'callback.create', callID: 'cb1', args: { protocol: 'http', label: 'blind-rce' } } })
          .then(r => r.json()) as { result: { channel: string; returnPath: string } };
        expect(created.result.returnPath).toBe('unknown');

        const polled = await postControl(capturedOpts, { sessionID: 'solver', operation: 'tool.execute', input: { tool: 'callback.poll', callID: 'cb2', args: { channel: created.result.channel } } })
          .then(r => r.json()) as { result: Record<string, unknown> };
        pollResult = polled.result;
        await h.toolAfter({ sessionID: rootId, tool: 'task', callID: 'disp', output: '<task id="solver" state="completed">\n</task>', metadata: { parentSessionId: rootId, sessionId: 'solver' } });
      }
    });

    expect(res.status).toBe('completed');
    expect(oastAuthSeen.every(h => h === `Bearer ${OAST_SECRET}`)).toBe(true);
    expect(deletedTokens).toEqual(['chan-tok-1']);
    expect(polledAfterClose).toBe(true);
    for (const key of ['activeConnections', 'unreadEvents', 'httpServeOutcomes']) expect(pollResult).not.toHaveProperty(key);
    expect(pollResult).toMatchObject({ observationState: 'event_observed', observedReturnPath: 'observed', untrusted: true, notice: CALLBACK_UNTRUSTED_NOTICE });
    expect(JSON.stringify(pollResult)).not.toContain(OAST_SECRET);
    expect(JSON.stringify(pollResult)).toContain('flag{synthetic}-<redacted>');

    const runDir = join(dir, 'runs', 'r-oast');
    const cbEvidence = await readFile(join(runDir, 'evidence', 'callbacks.json'), 'utf8');
    const runJson = await readFile(join(runDir, 'state', 'run.json'), 'utf8');
    const progress = await readFile(join(runDir, 'progress.jsonl'), 'utf8');
    expect(JSON.parse(cbEvidence)).toMatchObject({ policy: 'allowed', status: 'available', backend: 'remote-http-oast', returnPath: 'unknown' });
    expect(JSON.parse(runJson).deployment).toMatchObject({ mode: 'local-docker', callback: { policy: 'allowed', backend: 'remote-http-oast' } });
    for (const text of [cbEvidence, runJson, progress]) expect(text).not.toContain(OAST_SECRET);
  });
});

describe('dual-profile HTTP scope, virtual hosts, TLS, quotas, and reachability separation', () => {
  it('enforces extraTargets multi-origin, same-IP unauthorized virtual hosts, Host headers, and redirects', async () => {
    const srvA = await listenHttp(temp, (req, res) => {
      if (req.url === '/hop-b') { res.writeHead(302, { location: `${srvB.origin}/landed` }); res.end(); return; }
      if (req.url === '/hop-out') { res.writeHead(302, { location: `${srvOut.origin}/nope` }); res.end(); return; }
      res.writeHead(200); res.end(`A:${req.headers.host}`);
    });
    const srvB = await listenHttp(temp, (req, res) => { res.writeHead(200); res.end(`B:${req.headers.host}`); });
    let outHits = 0;
    const srvOut = await listenHttp(temp, (_q, res) => { outHits++; res.end('outside'); });

    const { dispatch: bindChild, exec } = await dualControl({
      challenges: [{
        id: 'multi',
        target: { protocol: 'http', url: `http://app.example.test:${srvA.port}` },
        extraTargets: [{ protocol: 'http', url: `http://api.example.test:${srvB.port}` }]
      }],
      deployment: { mode: 'remote-competition', route: 'vpn', callback: { policy: 'disabled' } }
    });
    // Direct http-tools test with fixed loopback resolver to test same-IP virtual host without external DNS.
    const work = temp.tempDir('vhost-');
    const resolve = async () => ['127.0.0.1'];
    const remoteAdapter = createHttpTools({
      target: `http://app.example.test:${srvA.port}`,
      authorizedTargets: [
        { url: `http://app.example.test:${srvA.port}`, allowInsecureTls: false },
        { url: `http://api.example.test:${srvA.port}`, allowInsecureTls: false }
      ],
      defaultTlsStrict: true,
      enforceHostHeaderScope: true,
      jar: new CookieJar(),
      workDir: work,
      resolve
    });
    const op = () => ({ run: 'r', sessionID: 's', callID: String(Math.random()), signal: new AbortController().signal, deadline: Date.now() + 10000 });

    expect((await remoteAdapter.request({ url: `http://app.example.test:${srvA.port}/` }, op())).preview).toBe(`A:app.example.test:${srvA.port}`);
    expect((await remoteAdapter.request({ url: `http://api.example.test:${srvA.port}/` }, op())).preview).toBe(`A:api.example.test:${srvA.port}`);
    await expect(remoteAdapter.request({ url: `http://evil.example.test:${srvA.port}/` }, op())).rejects.toMatchObject({ code: 'scope' });
    await expect(remoteAdapter.request({ url: `http://app.example.test:${srvA.port}/`, headers: { Host: 'evil.example.test' } }, op())).rejects.toMatchObject({ code: 'scope' });
    expect((await remoteAdapter.request({ url: `http://app.example.test:${srvA.port}/`, headers: { Host: 'api.example.test' } }, op())).preview).toBe('A:api.example.test');

    // ControlService multi-origin redirects: in-scope between primary and extra target succeeds, outside stops.
    await bindChild('solver', 'domain-solver', 'multi');
    const inScope = await exec('solver', 'http.request', { url: `http://127.0.0.1:${srvA.port}/hop-b` }).catch(() => null);
    expect(inScope).toBeNull(); // 127.0.0.1 is NOT app.example.test!

    const { dispatch: bindIp, exec: execIp } = await dualControl({
      challenges: [{
        id: 'ip-multi',
        target: { protocol: 'http', url: srvA.origin },
        extraTargets: [{ protocol: 'http', url: srvB.origin }]
      }],
      deployment: { mode: 'remote-competition', route: 'public', callback: { policy: 'disabled' } }
    });
    await bindIp('s2', 'domain-solver', 'ip-multi');
    const rOk = await execIp('s2', 'http.request', { url: `${srvA.origin}/hop-b`, follow_redirects: true }) as { preview: string; redirectChain: Array<{ origin: string }> };
    expect(rOk.preview).toContain('B:');
    expect(rOk.redirectChain.map(h => h.origin)).toEqual([srvA.origin, srvB.origin]);

    const rStop = await execIp('s2', 'http.request', { url: `${srvA.origin}/hop-out`, follow_redirects: true }) as { redirectChain: Array<{ stopped?: string }> };
    expect(rStop.redirectChain.at(-1)?.stopped).toBe('out_of_scope');
    expect(outHits).toBe(0);
  });

  it.skipIf(!hasOpenssl)('defaults to strict TLS under remote-competition, supports per-entry tls:insecure, and never marks TLS errors as target.unreachable', async () => {
    const sStrict = await listenHttps(temp, tlsMaterial!, (_q, r) => r.end('strict-ok'));
    const sInsecure = await listenHttps(temp, tlsMaterial!, (_q, r) => r.end('insecure-ok'));
    const probes: unknown[] = [];

    const { service, dispatch: bindChild, exec } = await dualControl({
      challenges: [{
        id: 'tls-chal',
        target: { protocol: 'https', url: sStrict.origin },
        extraTargets: [{ protocol: 'https', url: sInsecure.origin, tls: 'insecure' }]
      }],
      deployment: { mode: 'remote-competition', route: 'public', callback: { policy: 'disabled' } },
      budget: { targetUnreachableRefusals: 1, targetUnreachableSpanMs: 1 },
      targetProbe: async (h, p, t) => { probes.push({ h, p, t }); return { reachable: false }; }
    });
    await bindChild('solver', 'domain-solver', 'tls-chal');

    // Primary https target has no tls override -> strict -> self-signed fails with tls verification failed.
    await expect(exec('solver', 'http.request', { url: `${sStrict.origin}/` })).rejects.toThrow('denied: tls verification failed');
    // Extra target explicitly opts into tls: 'insecure' -> allowed.
    const ok = await exec('solver', 'http.request', { url: `${sInsecure.origin}/` }) as { status: number; preview: string };
    expect(ok).toMatchObject({ status: 200, preview: 'insecure-ok' });

    // TLS error must NEVER establish target.unreachable or trigger TCP recheck.
    expect(probes).toEqual([]);
    expect(service.targetUnreachableSnapshot()).toEqual({});

    // In local-docker mode, omitted tls stays relaxed (backward compatible) while explicit tls: 'strict' rejects self-signed.
    const { dispatch: bindLocal, exec: execLocal } = await dualControl({
      challenges: [{
        id: 'tls-local',
        target: { protocol: 'https', url: sInsecure.origin },
        extraTargets: [{ protocol: 'https', url: sStrict.origin, tls: 'strict' }]
      }],
      deployment: { mode: 'local-docker', callback: { policy: 'disabled' } }
    });
    await bindLocal('ls', 'domain-solver', 'tls-local');
    await expect(execLocal('ls', 'http.request', { url: `${sInsecure.origin}/` })).resolves.toMatchObject({ preview: 'insecure-ok' });
    await expect(execLocal('ls', 'http.request', { url: `${sStrict.origin}/` })).rejects.toThrow('denied: tls verification failed');
  });

  it('tracks HTTP rate per hop origin, shares run hop cap, and isolates target.unreachable per origin', async () => {
    const srvA = await listenHttp(temp, (_q, r) => r.end('A'));
    const closedPort = await freePort();
    const closedOrigin = `http://127.0.0.1:${closedPort}`;
    let now = 1_000_000;
    const { service, dispatch: bindChild, exec } = await dualControl({
      challenges: [{
        id: 'origins',
        target: { protocol: 'http', url: srvA.origin },
        extraTargets: [{ protocol: 'http', url: closedOrigin }]
      }],
      deployment: { mode: 'remote-competition', route: 'public', callback: { policy: 'disabled' } },
      budget: { httpRatePerSecond: 1, httpBurst: 2, maxHttpHops: 4, targetUnreachableRefusals: 2, targetUnreachableSpanMs: 1000 },
      targetClock: () => now,
      targetProbe: async () => ({ reachable: false, error: 'ECONNREFUSED' })
    });
    await bindChild('solver', 'domain-solver', 'origins');

    // Origin A exhausts its burst of 2, while origin B still has its own bucket (refused at TCP).
    await expect(exec('solver', 'http.request', { url: `${srvA.origin}/1` })).resolves.toMatchObject({ status: 200 });
    await expect(exec('solver', 'http.request', { url: `${srvA.origin}/2` })).resolves.toMatchObject({ status: 200 });
    await expect(exec('solver', 'http.request', { url: `${srvA.origin}/3` })).rejects.toThrow('denied: http rate');

    await expect(exec('solver', 'http.request', { url: `${closedOrigin}/1` })).rejects.toThrow('denied: connection refused');
    now += 2000;
    await expect(exec('solver', 'http.request', { url: `${closedOrigin}/2` })).rejects.toThrow('denied: connection refused');
    // 4 hops total started (2 to srvA + 2 to closedOrigin) -> next hop hits run total cap!
    await expect(exec('solver', 'http.request', { url: `${closedOrigin}/3` })).rejects.toThrow('denied: http run total');

    // Give the async TCP recheck probe a tick to settle, then verify origin B is marked unreachable even though origin A succeeded.
    await new Promise(r => setTimeout(r, 20));
    expect(service.targetUnreachableSnapshot()).toMatchObject({
      origins: { origin: closedOrigin, count: 2, active: true }
    });
  });
});

describe('tier-1 passive callback tools (policy, HTTP/TCP, caps, permissions, cleanup)', () => {
  // progress.read carries only the host callback configuration so Coordinator and Critic can tell
  // "unconfigured/prohibited" from "available but no channel/event this run"; no dynamic counts.
  it('exposes callback configuration availability through the real progress.read entry for Coordinator and Critic', async () => {
    const cases = [
      [{ policy: 'disabled' }, { status: 'unconfigured', returnPath: 'not_applicable', backend: null }],
      [{ policy: 'prohibited' }, { status: 'prohibited', returnPath: 'not_applicable', backend: null }],
      [{ policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'verified' }, { status: 'available', returnPath: 'verified', backend: 'local-listener', advertiseScope: 'loopback', allowRespond: false, httpStatic: false }],
      [{ policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'unknown' }, { status: 'available', returnPath: 'unknown', backend: 'local-listener', advertiseScope: 'loopback', allowRespond: false, httpStatic: false }]
    ] as const;
    for (const [callback, expected] of cases) {
      const { dispatch: bindChild, exec } = await dualControl({
        challenges: [{ id: 'web' }],
        deployment: { mode: 'local-docker', callback }
      });
      await bindChild('critic', 'recovery-critic');
      for (const reader of ['root', 'critic']) {
        const digest = await exec(reader, 'progress.read', { limit: 5 }) as Record<string, unknown>;
        expect(digest.schema).toBe('progress-digest/v1');
        expect(digest.callback).toEqual(expected);
        expect(Object.keys(digest.callback as object).sort()).toEqual(
          expected.status === 'available' ? ['advertiseScope', 'allowRespond', 'backend', 'httpStatic', 'returnPath', 'status'] : ['backend', 'returnPath', 'status']);
        expect(digest).not.toHaveProperty('totalEvents');
        expect(digest).not.toHaveProperty('activeChannels');
      }
      await expect(exec('critic', 'challenge.list')).rejects.toThrow('tool not permitted');
    }
  });

  it('degrades explicitly when disabled or prohibited while preserving http.request', async () => {
    const srv = await listenHttp(temp, (_q, r) => r.end('ok'));
    for (const [policy, expectedStatus, code] of [
      ['disabled', 'unconfigured', 'denied: callback unconfigured'],
      ['prohibited', 'prohibited', 'denied: callback prohibited']
    ] as const) {
      const { dispatch: bindChild, exec } = await dualControl({
        challenges: [{ id: 'web', target: { protocol: 'http', url: srv.origin } }],
        deployment: { mode: 'remote-competition', route: 'vpn', callback: { policy } }
      });
      await bindChild('in', 'intake');
      const listed = await exec('in', 'challenge.list') as Record<string, unknown>;
      expect(listed.deployment).toEqual({ mode: 'remote-competition', route: 'vpn' });
      expect(listed.callback).toEqual({ status: expectedStatus, returnPath: 'not_applicable', backend: null });

      await bindChild('ds', 'domain-solver', 'web');
      await expect(exec('ds', 'callback.create', { protocol: 'http' })).rejects.toThrow(code);
      await expect(exec('ds', 'http.request', { url: `${srv.origin}/` })).resolves.toMatchObject({ status: 200, preview: 'ok' });
    }
  });

  it('handles HTTP/TCP passive capture, empty 200 / 404 / zero-byte TCP, wait_ms wakeup, workspace read + publish, redaction, and caps', async () => {
    const srv = await listenHttp(temp, (_q, r) => r.end('target'));
    const { service, dispatch: bindChild, exec } = await dualControl({
      challenges: [
        { id: 'c1', target: { protocol: 'http', url: srv.origin } },
        { id: 'c2', target: { protocol: 'http', url: srv.origin } }
      ],
      deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'unknown' } },
      redactions: [CONTROL_SECRET],
      maxConcurrentSolversPerChallenge: 0
    });

    await bindChild('in', 'intake');
    const listed = await exec('in', 'challenge.list') as { callback: unknown };
    expect(listed.callback).toEqual({ status: 'available', returnPath: 'unknown', backend: 'local-listener', advertiseScope: 'loopback', allowRespond: false, httpStatic: false });

    await bindChild('ds1', 'domain-solver', 'c1');
    await bindChild('ds2', 'domain-solver', 'c1');
    await bindChild('ds_other', 'domain-solver', 'c2');

    // HTTP channel
    const httpCb = await exec('ds1', 'callback.create', { protocol: 'http', label: 'blind-rce' }) as {
      channel: string; url: string; host: string; port: number; returnPath: string; observedReturnPath: string; untrusted: boolean; notice: string;
    };
    expect(httpCb.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+$/);
    expect(httpCb.returnPath).toBe('unknown');
    expect(httpCb.observedReturnPath).toBe('unobserved');
    expect(httpCb.untrusted).toBe(true);
    expect(httpCb.notice).toBe(CALLBACK_UNTRUSTED_NOTICE);

    // Unknown token path returns 404 and records nothing.
    const notFound = await fetch(`http://${httpCb.host}:${httpCb.port}/unknown-token-1234/probe`);
    expect(notFound.status).toBe(404);
    expect(await notFound.text()).toBe('');

    // Initial poll -> return_path_unknown, 0 events.
    const beforePoll = await exec('ds1', 'callback.poll', { channel: httpCb.channel }) as { observationState: string; observedReturnPath: string; events: unknown[]; nextCursor: string };
    expect(beforePoll.observationState).toBe('return_path_unknown');
    expect(beforePoll.observedReturnPath).toBe('unobserved');
    expect(beforePoll.events).toEqual([]);
    expect(beforePoll.nextCursor).toBe('0');

    // Start long-poll wait_ms=5000 and send HTTP callback concurrently -> wakes early!
    const waitStarted = Date.now();
    const pendingPoll = exec('ds1', 'callback.poll', { channel: httpCb.channel, wait_ms: 5000 });
    await new Promise(r => setTimeout(r, 30));
    const cbResp = await fetch(`${httpCb.url}/exfil?leak=${CONTROL_SECRET}`, {
      method: 'POST',
      headers: { 'x-token': CONTROL_SECRET, 'content-type': 'text/plain' },
      body: `flag{synthetic}|secret=${CONTROL_SECRET}`
    });
    expect(cbResp.status).toBe(200);
    expect(await cbResp.text()).toBe('');

    const woken = await pendingPoll as {
      observationState: string;
      returnPath: string;
      observedReturnPath: string;
      events: Array<{ id: number; method: string; path: string; headers: Record<string, string>; bodyPath: string; bodyBytes: number; bodyTruncated: boolean; preview: string }>;
      nextCursor: string;
    };
    expect(Date.now() - waitStarted).toBeLessThan(3000);
    expect(woken.observationState).toBe('event_observed');
    // 靜態 returnPath 是部署設定，不隨觀測改變。
    expect(woken).toMatchObject({ returnPath: 'unknown', observedReturnPath: 'observed' });
    expect(woken.events).toHaveLength(1);
    const ev = woken.events[0]!;
    expect(ev.method).toBe('POST');
    expect(ev.path).toContain('<redacted>');
    expect(ev.path).not.toContain(CONTROL_SECRET);
    expect(ev.headers['x-token']).toBe('<redacted>');
    expect(ev.preview).toContain('flag{synthetic}');
    expect(ev.preview).not.toContain(CONTROL_SECRET);
    expect(ev.bodyPath).toMatch(/^callbacks\//);

    // Body file is readable via workspace.read and publishable via artifact.publish!
    const wsRead = await exec('ds1', 'workspace.read', { path: ev.bodyPath }) as { text: string };
    expect(wsRead.text).toBe('flag{synthetic}|secret=<redacted>');
    const pub = await exec('ds1', 'artifact.publish', { source: 'file', path: ev.bodyPath }) as { ref: string };
    expect(pub.ref).toBeTruthy();
    // Host-owned read-only root: listed, readable, never writable, and not under the container-writable work/ directory.
    const rootsListed = await exec('ds1', 'workspace.list', {}) as { entries: Array<{ name: string }> };
    expect(rootsListed.entries.map(e => e.name)).toEqual(['callbacks', 'materials', 'published', 'work']);
    await expect(exec('ds1', 'workspace.write', { path: ev.bodyPath, content: 'forged' })).rejects.toThrow('denied: write target');
    await expect(exec('ds1', 'workspace.read', { path: 'work/callbacks' })).rejects.toThrow('denied: workspace path');
    expect((await exec('ds1', 'workspace.search', { needle: 'flag{synthetic}' }) as { matches: Array<{ path: string }> }).matches.map(m => m.path)).toContain(ev.bodyPath);

    // Oversized body (> MAX_EVENT_BYTES) is truncated and event count > MAX_EVENTS_PER_CHANNEL counts droppedEvents.
    const bigRes = await fetch(`${httpCb.url}/big`, { method: 'POST', body: Buffer.alloc(MAX_EVENT_BYTES + 2048, 0x41) });
    expect(bigRes.status).toBe(200);
    const bigPoll = await exec('ds1', 'callback.poll', { channel: httpCb.channel, cursor: woken.nextCursor }) as { events: Array<{ bodyBytes: number; bodyTruncated: boolean }>; nextCursor: string };
    expect(bigPoll.events[0]).toMatchObject({ bodyBytes: MAX_EVENT_BYTES, bodyTruncated: true });

    for (let i = 0; i < MAX_EVENTS_PER_CHANNEL; i++) {
      const r = await fetch(`${httpCb.url}/spam/${i}`, { method: 'POST', body: 'x' });
      expect(r.status).toBe(200);
    }
    const spamPoll = await exec('ds1', 'callback.poll', { channel: httpCb.channel, cursor: bigPoll.nextCursor, limit: 50 }) as { totalEvents: number; droppedEvents: number };
    expect(spamPoll.totalEvents).toBe(MAX_EVENTS_PER_CHANNEL + 2);
    expect(spamPoll.droppedEvents).toBe(2);

    // Ownership isolation: another session on the same challenge or another challenge cannot poll or close.
    await expect(exec('ds2', 'callback.poll', { channel: httpCb.channel })).rejects.toThrow('denied: callback handle');
    await expect(exec('ds_other', 'callback.close', { channel: httpCb.channel })).rejects.toThrow('denied: callback handle');

    // TCP channel: zero bytes written back by server, raw bytes captured.
    const tcpCb = await exec('ds1', 'callback.create', { protocol: 'tcp', label: 'raw-tcp' }) as { channel: string; host: string; port: number; url?: string };
    expect(tcpCb.url).toBeUndefined();
    const tcpReply = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const sock = connect({ host: tcpCb.host, port: tcpCb.port }, () => {
        sock.end(Buffer.from('tcp-flag{synthetic}'));
      });
      sock.on('data', c => chunks.push(c));
      sock.once('end', () => resolve(Buffer.concat(chunks)));
      sock.once('error', reject);
    });
    expect(tcpReply.length).toBe(0);
    const tcpPoll = await exec('ds1', 'callback.poll', { channel: tcpCb.channel, wait_ms: 1000 }) as { events: Array<{ bodyPath: string; preview: string }> };
    expect(tcpPoll.events).toHaveLength(1);
    expect(tcpPoll.events[0]!.preview).toBe('tcp-flag{synthetic}');

    // Per-session limit (MAX_CALLBACKS_PER_SESSION = 4): already created 2, create 2 more, 5th fails.
    const ch3 = await exec('ds1', 'callback.create', { protocol: 'http' }) as { channel: string };
    const ch4 = await exec('ds1', 'callback.create', { protocol: 'tcp' }) as { channel: string; host: string; port: number };
    expect(MAX_CALLBACKS_PER_SESSION).toBe(4);
    await expect(exec('ds1', 'callback.create', { protocol: 'http' })).rejects.toThrow('denied: callback session active limit');
    const limitAudit = service.audit.filter(a => !a.allow && (a.detail as { tool?: string } | undefined)?.tool === 'callback.create').at(-1);
    expect(JSON.parse(String((limitAudit!.detail as { error?: string }).error))).toEqual({ scope: 'session', kind: 'active', count: 4, limit: 4 });

    // Close one channel cleanly, and verify revoke() closes remaining open session channels (including TCP listener socket).
    await expect(exec('ds1', 'callback.close', { channel: httpCb.channel })).resolves.toMatchObject({ closed: true });
    expect((await fetch(`${httpCb.url}/after-close`)).status).toBe(404);
    await service.revoke('ds1');
    await expect(new Promise<void>((resolve, reject) => {
      const s = connect({ host: ch4.host, port: ch4.port });
      s.once('connect', () => { s.destroy(); reject(new Error('port still open')); });
      s.once('error', () => resolve());
    })).resolves.toBeUndefined();

    // Unused ch3 was also closed by revoke; open one in ds2 and verify stopAll closes it too.
    const ch5 = await exec('ds2', 'callback.create', { protocol: 'http' }) as { url: string; host: string; port: number };
    expect((await fetch(`${ch5.url}/alive`)).status).toBe(200);
    await service.stopAll('test stop');
    await expect(fetch(`${ch5.url}/dead`)).rejects.toThrow();
    void ch3;
  });

  it('denies callback tools to non-solver roles, gates callback.create during Recon closure, and exposes zero Tier-2 plugin args', async () => {
    const srv = await listenHttp(temp, (_q, r) => r.end('ok'));
    const { service, dispatch: bindChild, exec } = await dualControl({
      challenges: [{ id: 'web', target: { protocol: 'http', url: srv.origin } }],
      deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener' } },
      budget: { reconMaxModelCalls: 3, reconClosureReserve: 1 }
    });
    // Engineer dispatch requires an active proposed candidate in the challenge workbook.
    await bindChild('ds', 'domain-solver', 'web');
    await exec('ds', 'recon.note', { slot: 'candidate', text: 'synthetic candidate' });

    for (const [sid, role, challenge] of [
      ['in', 'intake', undefined],
      ['eng', 'engineer', 'web'],
      ['ref', 'reference', undefined],
      ['strat', 'strategy', undefined],
      ['critic', 'recovery-critic', undefined]
    ] as const) {
      await bindChild(sid, role, challenge);
      for (const tool of ['callback.create', 'callback.poll', 'callback.close']) {
        await expect(service.handle(sid, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID: `b-${sid}-${tool}`, args: {} }))
          .rejects.toThrow('denied: tool not permitted');
        await expect(service.handle(sid, 'tool.execute', { tool, callID: `e-${sid}-${tool}`, args: {} }))
          .rejects.toThrow('denied: tool not permitted');
      }
    }
    // Verifier also denied callback.* at both tool.before and tool.execute
    await exec('eng', 'workspace.write', { path: 'work/c.txt', content: 'x' });
    const art = await exec('eng', 'artifact.publish', { source: 'file', path: 'work/c.txt' }) as { ref: string };
    const pkg = await exec('eng', 'package.publish', { candidate: { ref: art.ref, start: 0, end: 1 }, files: [], extraction: 'all', premises: [] }) as { version: string };
    await bindChild('ver', 'verifier', 'web', pkg.version);
    for (const tool of ['callback.create', 'callback.poll', 'callback.close']) {
      await expect(service.handle('ver', 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID: `b-ver-${tool}`, args: {} }))
        .rejects.toThrow('denied: tool not permitted');
      await expect(service.handle('ver', 'tool.execute', { tool, callID: `e-ver-${tool}`, args: {} }))
        .rejects.toThrow('denied: tool not permitted');
    }
    await expect(service.handle('root', 'tool.execute', { tool: 'callback.create', callID: 'e-root', args: {} }))
      .rejects.toThrow('denied: tool not permitted');

    // Recon closure allows poll & close, denies create.
    await bindChild('rec', 'recon', 'web');
    const created = await exec('rec', 'callback.create', { protocol: 'http' }) as { channel: string };
    await service.handle('rec', 'model.call', { agent: 'recon' });
    await service.handle('rec', 'model.call', { agent: 'recon' }); // 2 of 3 = closure starts (3 - 1 = 2)!
    await expect(exec('rec', 'callback.create', { protocol: 'http' })).rejects.toThrow(/recon closure/);
    await expect(exec('rec', 'callback.poll', { channel: created.channel })).resolves.toMatchObject({ status: 'open' });
    await expect(exec('rec', 'callback.close', { channel: created.channel })).resolves.toMatchObject({ closed: true });

    // Plugin registration check: strictly Tier-1 fields only, zero Tier-2 custom response/redirect args.
    const h = createPluginHarness({
      controlUrl: 'http://127.0.0.1:43210/control',
      controlToken: 'x'.repeat(40),
      tools: ['callback.create', 'callback.poll', 'callback.close']
    });
    expect(h.toolIds()).toEqual(['ctf_callback_close', 'ctf_callback_create', 'ctf_callback_poll']);
    expect(schemaKeys('callback.create')).toEqual(['http_response', 'http_routes', 'label', 'protocol', 'responses', 'tcp_framing']);
    expect(schemaKeys('callback.poll')).toEqual(['channel', 'cursor', 'limit', 'wait_ms']);
    expect(schemaKeys('callback.close')).toEqual(['channel']);
  });
});

// ---------------------------------------------------------------- CAP-1 (capability enhancement design v1)
// Host callback capability truth (allowRespond / httpStatic) is projected identically through availability() / snapshot() and
// the four read entries. The backend never opens a listener and advertises a reserved documentation address.

const local = { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'unknown' } as const;
const remote = { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://192.0.2.10:9', returnPath: 'unknown' } as const;
const COMPACT_KEYS = ['backend', 'returnPath', 'status'];
const AVAILABLE_LOCAL_KEYS = ['advertiseScope', 'allowRespond', 'backend', 'httpStatic', 'returnPath', 'status'];
const reservedBackend = () => new RecordingCallbackBackend('192.0.2.10');

describe('CAP-1 CallbackManager capability truth', () => {
  it('keeps the compact three-field shape for disabled and prohibited even when both opt-ins are set', () => {
    for (const [policy, status] of [['disabled', 'unconfigured'], ['prohibited', 'prohibited']] as const) {
      const manager = new CallbackManager({ config: { policy } as never, backend: reservedBackend(), deploymentMode: 'local-docker',
        allowRespond: true, allowHttpStatic: true });
      expect(manager.availability()).toEqual({ status, returnPath: 'not_applicable', backend: null });
      expect(Object.keys(manager.availability()).sort()).toEqual(COMPACT_KEYS);
      expect(manager.respondEnabled()).toBe(false);
      expect(manager.httpStaticEnabled()).toBe(false);
      expect(manager.snapshot()).toMatchObject({ status, allowRespond: false, httpStatic: false });
    }
  });

  it('reports each allowRespond x httpStatic combination of a local listener', () => {
    for (const allowRespond of [false, true]) {
      for (const allowHttpStatic of [false, true]) {
        const label = `respond=${allowRespond} static=${allowHttpStatic}`;
        const manager = new CallbackManager({ config: local as never, backend: reservedBackend(), deploymentMode: 'local-docker',
          allowRespond, allowHttpStatic });
        expect(manager.availability(), label).toEqual({ status: 'available', returnPath: 'unknown', backend: 'local-listener',
          advertiseScope: 'loopback', allowRespond, httpStatic: allowHttpStatic });
        expect(Object.keys(manager.availability()).sort(), label).toEqual(AVAILABLE_LOCAL_KEYS);
        expect(manager.respondEnabled(), label).toBe(allowRespond);
        expect(manager.httpStaticEnabled(), label).toBe(allowHttpStatic);
        expect(manager.snapshot(), label).toMatchObject({ allowRespond, httpStatic: allowHttpStatic });
      }
    }
  });

  it('defaults allowRespond to false and keeps httpStatic behind an explicit local-docker mode', () => {
    const plain = new CallbackManager({ config: local as never, backend: reservedBackend() });
    expect(plain.availability()).toMatchObject({ allowRespond: false, httpStatic: false });
    const implicit = new CallbackManager({ config: local as never, backend: reservedBackend(), allowRespond: true, allowHttpStatic: true });
    expect(implicit.availability()).toMatchObject({ allowRespond: true, httpStatic: false });
  });

  it('reports both false for a remote endpoint, which refuses static responses', () => {
    const manager = new CallbackManager({ config: remote as never, backend: reservedBackend(), deploymentMode: 'local-docker',
      allowRespond: true, allowHttpStatic: true });
    expect(manager.availability()).toEqual({ status: 'available', returnPath: 'unknown', backend: 'remote-http-oast', allowRespond: false, httpStatic: false });
    expect(manager.respondEnabled()).toBe(false);
    expect(manager.httpStaticEnabled()).toBe(false);
    expect(manager.snapshot()).toMatchObject({ allowRespond: false, httpStatic: false });
  });
});

const HEADER = '[CTF investigation context]\n';

async function capControl(deployment: unknown, budget: Record<string, unknown>) {
  const fixture = await createControlFixture(temp, {
    runId: 'run-cap-v1', statement: true, store: { redactions: [] }, redactions: [],
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, ...budget } as never,
    deployment, callbackBackend: reservedBackend(), maxConcurrentSolversPerChallenge: 0
  });
  const prepare = async (sessionID: string, input: Record<string, unknown>) => {
    const res = await fixture.service.handle(sessionID, 'context.prepare', input) as { text: string; version: string };
    expect(res.text.startsWith(HEADER)).toBe(true);
    return { version: res.version, body: JSON.parse(res.text.slice(HEADER.length)) };
  };
  return { ...fixture, prepare };
}

describe('CAP-1 ControlService read entries', () => {
  it('projects the same callback truth through intake, progress.read, challenge.list and domain-solver context.prepare', async () => {
    const cases = [
      [{ allowCallbackRespond: true, allowCallbackHttpStatic: true }, { allowRespond: true, httpStatic: true }],
      [{ allowCallbackRespond: true }, { allowRespond: true, httpStatic: false }],
      [{ allowCallbackHttpStatic: true }, { allowRespond: false, httpStatic: true }],
      [{}, { allowRespond: false, httpStatic: false }]
    ] as const;
    for (const [budget, truth] of cases) {
      const label = JSON.stringify(budget);
      const expected = { status: 'available', returnPath: 'unknown', backend: 'local-listener', advertiseScope: 'loopback', ...truth };
      const { service, dispatch: bindChild, exec, prepare } = await capControl({ mode: 'local-docker', callback: local }, budget);
      const digest = await exec('root', 'progress.read', { limit: 5 }) as { callback: unknown };
      expect(digest.callback, label).toEqual(expected);
      await bindChild('in', 'intake');
      const listed = await exec('in', 'challenge.list') as { callback: unknown };
      expect(listed.callback, label).toEqual(expected);
      const intake = await prepare('root', { placement: 'chat.message', messageID: 'm-root' });
      expect(intake.body.intake.callback, label).toEqual(expected);
      await bindChild('ds', 'domain-solver', 'web');
      const solver = await prepare('ds', { placement: 'chat.message', messageID: 'm-ds' });
      expect(solver.body.mode, label).toBe('full');
      expect(solver.body.state.callback, label).toEqual(expected);
      expect(service.callbackSnapshot(), label).toMatchObject(truth);
    }
  });

  it('keeps callback.create refusals in step with the projected truth', async () => {
    const { dispatch: bindChild, exec, prepare } = await capControl({ mode: 'local-docker', callback: local }, {});
    await bindChild('ds', 'domain-solver', 'web');
    const { body } = await prepare('ds', { placement: 'chat.message', messageID: 'm-ds' });
    expect(body.state.callback).toMatchObject({ allowRespond: false, httpStatic: false });
    await expect(exec('ds', 'callback.create', { protocol: 'tcp', responses: [Buffer.from('synthetic').toString('base64')] }))
      .rejects.toThrow('callback respond disabled');
    await expect(exec('ds', 'callback.create', { protocol: 'http', http_response: { status: 200, content_type: 'text/plain',
      body_base64: Buffer.from('synthetic').toString('base64') } })).rejects.toThrow('callback http static disabled');
  });

  it('adds state.callback for recon and domain-solver only, and does not resend it in a delta', async () => {
    const { store, dispatch: bindChild, bindDirect, prepare } = await capControl({ mode: 'local-docker', callback: local },
      { allowCallbackRespond: true, allowCallbackHttpStatic: true });
    const expected = { status: 'available', returnPath: 'unknown', backend: 'local-listener', advertiseScope: 'loopback', allowRespond: true, httpStatic: true };

    // Engineer has no challenge.assign route; bind it directly to the same challenge.
    bindDirect('eng', 'engineer', 'web');
    const engineer = await prepare('eng', { placement: 'chat.message', messageID: 'm-eng' });
    expect(engineer.body.mode).toBe('full');
    expect(engineer.body.state).toBeDefined();
    expect(engineer.body.state).not.toHaveProperty('callback');

    bindDirect('rc', 'recon', 'web');
    const recon = await prepare('rc', { placement: 'chat.message', messageID: 'm-rc' });
    expect(recon.body.state.callback).toEqual(expected);

    await bindChild('ds', 'domain-solver', 'web');
    const full = await prepare('ds', { placement: 'chat.message', messageID: 'm-ds' });
    expect(full.body.state.callback).toEqual(expected);
    store!.note({ run: 'run-cap-v1', challenge: 'web', session: 'ds', role: 'domain-solver', call: 'f1', message: 'm1' },
      { slot: 'facts', text: 'synthetic fact' }, () => true);
    const delta = await prepare('ds', { placement: 'tool.execute.after', callID: 'c-ds', visibleVersion: full.version });
    expect(delta.body.mode).toBe('delta');
    expect(delta.version).not.toBe(full.version);
    expect(delta.body.state ?? {}).not.toHaveProperty('callback');
  });
});

// ---------------------------------------------------------------- V19 Batch 4b (A4)
// Callback capability snapshot: the set of protocol modes ControlService admits, projected consistently through
// availability-compatible snapshots and read entries. Fresh objects/arrays per call; no dynamic protocol behaviour.

const REMOTE_CAPABILITIES = {
  backend: 'remote-http-oast',
  tcp: { availableModes: ['receive_only'], dynamicProtocol: false, responsesQueuedSemantics: 'not_applicable' },
  http: { availableModes: ['remote_passive'], dynamicHandler: false, maxStaticServesPerChannel: 0, maxStaticRoutes: 0 }
} as const;

function localCapabilities(respond: boolean, httpStatic: boolean) {
  return {
    backend: 'local-listener',
    tcp: {
      availableModes: respond ? ['receive_only', 'static_prefilled_sequence'] : ['receive_only'],
      dynamicProtocol: false,
      ...(respond ? { framingModes: ['chunk', 'delimiter', 'byte_count'] } : {}),
      responsesQueuedSemantics: 'local_socket_write_only'
    },
    http: {
      availableModes: httpStatic ? ['default_empty_200', 'static_single_response', 'static_exact_routes'] : ['default_empty_200'],
      dynamicHandler: false,
      maxStaticServesPerChannel: httpStatic ? MAX_STATIC_HTTP_SERVES_PER_CHANNEL : 0,
      maxStaticRoutes: httpStatic ? MAX_STATIC_HTTP_ROUTES : 0,
      overflowOrMissStatus: 404
    }
  };
}

describe('V19 Batch 4b T4b-01/02 CallbackManager capability snapshot', () => {
  it('returns null for disabled, prohibited and missing-backend configurations without capabilities in snapshot()', () => {
    for (const policy of ['disabled', 'prohibited'] as const) {
      for (const allowRespond of [false, true]) {
        for (const allowHttpStatic of [false, true]) {
          const manager = new CallbackManager({ config: { policy } as never, backend: reservedBackend(), deploymentMode: 'local-docker',
            allowRespond, allowHttpStatic });
          expect(manager.availability().status).toBe(policy === 'disabled' ? 'unconfigured' : 'prohibited');
          expect(manager.capabilitySnapshot()).toBeNull();
          expect(manager.snapshot()).not.toHaveProperty('capabilities');
        }
      }
    }
    // C03: policy allowed but backend missing -> availability says available with backend null, capabilities fail closed.
    for (const allowRespond of [false, true]) {
      for (const allowHttpStatic of [false, true]) {
        const manager = new CallbackManager({ config: { policy: 'allowed', returnPath: 'unknown' } as never, backend: reservedBackend(),
          deploymentMode: 'local-docker', allowRespond, allowHttpStatic });
        expect(manager.availability()).toEqual({ status: 'available', returnPath: 'unknown', backend: null, allowRespond: false, httpStatic: false });
        expect(manager.capabilitySnapshot()).toBeNull();
        expect(manager.snapshot()).not.toHaveProperty('capabilities');
      }
    }
    // Unknown backend values fail closed instead of falling through to the local-listener truth.
    const unknown = new CallbackManager({ config: { policy: 'allowed', backend: 'unknown', returnPath: 'unknown' } as never,
      backend: reservedBackend(), deploymentMode: 'local-docker', allowRespond: true, allowHttpStatic: true });
    expect(unknown.availability().backend).toBe('unknown');
    expect(unknown.capabilitySnapshot()).toBeNull();
    expect(unknown.snapshot()).not.toHaveProperty('capabilities');
  });

  it('C04: remote-http-oast exposes receive_only/remote_passive semantics without local-only fields', () => {
    for (const deploymentMode of ['local-docker', 'remote-competition', undefined] as const) {
      for (const allowRespond of [false, true]) {
        for (const allowHttpStatic of [false, true]) {
          const manager = new CallbackManager({ config: remote as never, backend: reservedBackend(),
            ...(deploymentMode ? { deploymentMode } : {}), allowRespond, allowHttpStatic });
          expect(manager.availability().status).toBe('available');
          const snapshot = manager.capabilitySnapshot();
          expect(snapshot).toEqual(REMOTE_CAPABILITIES);
          expect(snapshot!.tcp).not.toHaveProperty('framingModes');
          expect(snapshot!.http).not.toHaveProperty('overflowOrMissStatus');
          expect(manager.snapshot().capabilities).toEqual(REMOTE_CAPABILITIES);
          expect(manager.snapshot().capabilities).not.toBe(snapshot);
        }
      }
    }
  });

  it('C05-C10: local-listener follows respondEnabled()/httpStaticEnabled() truth and returns fresh objects and arrays', () => {
    const cases = [
      { label: 'C05', deploymentMode: 'local-docker', allowRespond: false, allowHttpStatic: false },
      { label: 'C06', deploymentMode: 'local-docker', allowRespond: true, allowHttpStatic: false },
      { label: 'C07', deploymentMode: 'local-docker', allowRespond: false, allowHttpStatic: true },
      { label: 'C08', deploymentMode: 'local-docker', allowRespond: true, allowHttpStatic: true },
      { label: 'C09', deploymentMode: 'remote-competition', allowRespond: true, allowHttpStatic: true, effectiveRespond: true, effectiveHttpStatic: false },
      { label: 'C10', deploymentMode: undefined, allowRespond: true, allowHttpStatic: true, effectiveRespond: true, effectiveHttpStatic: false }
    ] as const;
    for (const c of cases) {
      const manager = new CallbackManager({ config: local as never, backend: reservedBackend(),
        ...(c.deploymentMode ? { deploymentMode: c.deploymentMode } : {}), allowRespond: c.allowRespond, allowHttpStatic: c.allowHttpStatic });
      const respond = 'effectiveRespond' in c ? c.effectiveRespond : c.allowRespond;
      const httpStatic = 'effectiveHttpStatic' in c ? c.effectiveHttpStatic : c.allowHttpStatic;
      expect(manager.availability().status, c.label).toBe('available');
      const snapshot = manager.capabilitySnapshot();
      expect(snapshot, c.label).toEqual(localCapabilities(respond, httpStatic));
      if (!respond) expect(snapshot!.tcp, c.label).not.toHaveProperty('framingModes');
      expect(snapshot!.http.overflowOrMissStatus, c.label).toBe(404);
      expect(manager.snapshot().capabilities, c.label).toEqual(localCapabilities(respond, httpStatic));
      // Fresh objects and arrays every call: mutating one never leaks into the next snapshot.
      const again = manager.capabilitySnapshot()!;
      expect(again, c.label).not.toBe(snapshot);
      expect(again.tcp, c.label).not.toBe(snapshot!.tcp);
      expect(again.http, c.label).not.toBe(snapshot!.http);
      expect(again.tcp.availableModes, c.label).not.toBe(snapshot!.tcp.availableModes);
      expect(again.http.availableModes, c.label).not.toBe(snapshot!.http.availableModes);
      expect(manager.snapshot().capabilities, c.label).not.toBe(manager.snapshot().capabilities);
    }
  });

  it('T4b-02: availability exact key sets and values stay unchanged; snapshot capabilities match capabilitySnapshot()', () => {
    for (const [policy, status] of [['disabled', 'unconfigured'], ['prohibited', 'prohibited']] as const) {
      const manager = new CallbackManager({ config: { policy } as never, backend: reservedBackend(), deploymentMode: 'local-docker',
        allowRespond: true, allowHttpStatic: true });
      const availability = manager.availability();
      expect(availability).toEqual({ status, returnPath: 'not_applicable', backend: null });
      expect(Object.keys(availability).sort()).toEqual(COMPACT_KEYS);
      expect(manager.snapshot()).not.toHaveProperty('capabilities');
    }
    for (const allowRespond of [false, true]) {
      for (const allowHttpStatic of [false, true]) {
        const manager = new CallbackManager({ config: local as never, backend: reservedBackend(), deploymentMode: 'local-docker',
          allowRespond, allowHttpStatic });
        const availability = manager.availability();
        expect(availability).toEqual({ status: 'available', returnPath: 'unknown', backend: 'local-listener',
          advertiseScope: 'loopback', allowRespond, httpStatic: allowHttpStatic });
        expect(Object.keys(availability).sort()).toEqual(AVAILABLE_LOCAL_KEYS);
        expect(manager.snapshot().capabilities).toEqual(manager.capabilitySnapshot());
      }
    }
    const remoteManager = new CallbackManager({ config: remote as never, backend: reservedBackend(), deploymentMode: 'local-docker',
      allowRespond: true, allowHttpStatic: true });
    expect(remoteManager.availability()).toEqual({ status: 'available', returnPath: 'unknown', backend: 'remote-http-oast',
      allowRespond: false, httpStatic: false });
    expect(Object.keys(remoteManager.availability()).sort()).toEqual(['allowRespond', 'backend', 'httpStatic', 'returnPath', 'status']);
    expect(remoteManager.snapshot().capabilities).toEqual(remoteManager.capabilitySnapshot());
  });
});

describe('V19 Batch 4b T4b-03/04 ControlService capability projections', () => {
  it('T4b-03: projects the same capability snapshot through intake, progress.read, state, challenge channels and admits matching modes', async () => {
    const cases = [
      { deployment: { mode: 'local-docker', callback: local }, budget: { allowCallbackRespond: true, allowCallbackHttpStatic: true }, expected: localCapabilities(true, true) },
      { deployment: { mode: 'local-docker', callback: local }, budget: { allowCallbackRespond: true }, expected: localCapabilities(true, false) },
      { deployment: { mode: 'local-docker', callback: local }, budget: { allowCallbackHttpStatic: true }, expected: localCapabilities(false, true) },
      { deployment: { mode: 'local-docker', callback: local }, budget: {}, expected: localCapabilities(false, false) },
      { deployment: { mode: 'remote-competition', route: 'public', callback: remote }, budget: { allowCallbackRespond: true, allowCallbackHttpStatic: true }, expected: REMOTE_CAPABILITIES }
    ];
    for (const [index, c] of cases.entries()) {
      const label = `case ${index}`;
      const { service, store, dispatch: bindChild, bindDirect, exec, prepare } = await capControl(c.deployment, c.budget);
      const expected = c.expected;
      expect(service.callbackSnapshot().capabilities, label).toEqual(expected);
      const channel = service.channelCapabilities(undefined, 'web').challenge!;
      expect(channel.callback, label).toMatchObject({ status: 'available',
        tcpModes: expected.tcp.availableModes, httpModes: expected.http.availableModes });
      const digest = await exec('root', 'progress.read', { limit: 5 }) as Record<string, any>;
      expect(digest.callbackCapabilities, label).toEqual(expected);
      expect(digest.channels.challenges.web.callback, label).toMatchObject({ status: 'available',
        tcpModes: expected.tcp.availableModes, httpModes: expected.http.availableModes });

      const intake = await prepare('root', { placement: 'chat.message', messageID: 'm-root' });
      expect(intake.body.intake.callback_capabilities, label).toEqual(expected);
      expect(intake.body.intake.challenges.every((ch: Record<string, unknown>) => !('callback_capabilities' in ch)), label).toBe(true);

      await bindChild('ds', 'domain-solver', 'web');
      const full = await prepare('ds', { placement: 'chat.message', messageID: 'm-ds' });
      expect(full.body.mode, label).toBe('full');
      expect(full.body.state.callback_capabilities, label).toEqual(expected);
      store!.note({ run: 'run-cap-v1', challenge: 'web', session: 'ds', role: 'domain-solver', call: 'f1', message: 'm1' },
        { slot: 'facts', text: 'synthetic fact' }, () => true);
      const delta = await prepare('ds', { placement: 'tool.execute.after', callID: 'c-ds', visibleVersion: full.version });
      expect(delta.body.mode, label).toBe('delta');
      expect(delta.body.state ?? {}, label).not.toHaveProperty('callback_capabilities');

      bindDirect('rc', 'recon', 'web');
      const recon = await prepare('rc', { placement: 'chat.message', messageID: 'm-rc' });
      expect(recon.body.state.callback_capabilities, label).toEqual(expected);
      bindDirect('eng', 'engineer', 'web');
      const engineer = await prepare('eng', { placement: 'chat.message', messageID: 'm-eng' });
      expect(engineer.body.state, label).not.toHaveProperty('callback_capabilities');
      expect(engineer.body.state, label).not.toHaveProperty('callback');

      // ControlService admission matches the advertised mode sets: local static TCP/HTTP are admitted only when listed;
      // remote admits and forwards plain TCP create and refuses local-only static HTTP at the ControlService gate.
      const responses = [Buffer.from('synthetic').toString('base64')];
      const httpResponse = { status: 200, content_type: 'text/plain', body_base64: responses[0] };
      const tcpModes: readonly string[] = expected.tcp.availableModes;
      const httpModes: readonly string[] = expected.http.availableModes;
      if (expected.backend === 'local-listener') {
        if (tcpModes.includes('static_prefilled_sequence')) {
          await expect(exec('ds', 'callback.create', { protocol: 'tcp', responses }), label).resolves.toMatchObject({ protocol: 'tcp' });
        } else {
          await expect(exec('ds', 'callback.create', { protocol: 'tcp', responses }), label).rejects.toThrow('callback respond disabled');
        }
        if (httpModes.includes('static_single_response')) {
          await expect(exec('ds', 'callback.create', { protocol: 'http', http_response: httpResponse }), label).resolves.toMatchObject({ protocol: 'http' });
        } else {
          await expect(exec('ds', 'callback.create', { protocol: 'http', http_response: httpResponse }), label).rejects.toThrow('callback http static disabled');
        }
      } else {
        await expect(exec('ds', 'callback.create', { protocol: 'tcp' }), label).resolves.toMatchObject({ protocol: 'tcp' });
        await expect(exec('ds', 'callback.create', { protocol: 'http', http_response: httpResponse }), label).rejects.toThrow('callback http static disabled');
      }
    }
  });

  it('T4b-04: disabled, prohibited and C03 (available, backend null) omit capability keys with unchanged baseline versions', async () => {
    // Freeze the clock so cross-budget projections have identical time-derived fields and their version digests are comparable.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    for (const callback of [{ policy: 'disabled' }, { policy: 'prohibited' }] as const) {
      const status = callback.policy === 'disabled' ? 'unconfigured' : 'prohibited';
      const intakeBodies: unknown[] = [];
      const intakeHashes: string[] = [];
      const intakeVersions: string[] = [];
      const fullVersions: string[] = [];
      const fullStates: unknown[] = [];
      for (const budget of [{}, { allowCallbackRespond: true, allowCallbackHttpStatic: true }]) {
        const { service, dispatch: bindChild, exec, prepare } = await capControl({ mode: 'local-docker', callback }, budget);
        const intake = await prepare('root', { placement: 'chat.message', messageID: 'm-root' });
        expect(intake.body.intake).not.toHaveProperty('callback_capabilities');
        expect(intake.body.intake.callback).toEqual({ status, returnPath: 'not_applicable', backend: null });
        intakeBodies.push(intake.body.intake);
        intakeHashes.push(digest(intake.body.intake));
        intakeVersions.push(intake.version);
        const digestReply = await exec('root', 'progress.read', { limit: 5 }) as Record<string, any>;
        expect(digestReply).not.toHaveProperty('callbackCapabilities');
        expect(digestReply.channels.challenges.web.callback).not.toHaveProperty('tcpModes');
        expect(digestReply.channels.challenges.web.callback).not.toHaveProperty('httpModes');
        expect(service.callbackSnapshot()).not.toHaveProperty('capabilities');
        expect(service.channelCapabilities(undefined, 'web').challenge!.callback).not.toHaveProperty('tcpModes');
        expect(service.channelCapabilities(undefined, 'web').challenge!.callback).not.toHaveProperty('httpModes');
        await bindChild('ds', 'domain-solver', 'web');
        const full = await prepare('ds', { placement: 'chat.message', messageID: 'm-ds' });
        expect(full.body.state).not.toHaveProperty('callback_capabilities');
        expect(full.body.state.callback).toEqual(intake.body.intake.callback);
        fullVersions.push(full.version);
        fullStates.push(full.body.state);
      }
      expect(intakeHashes[0]).toBe(intakeHashes[1]);
      expect(intakeBodies[0]).toEqual(intakeBodies[1]);
      expect(intakeVersions[0]).toBe(intakeVersions[1]);
      expect(fullStates[0]).toEqual(fullStates[1]);
      expect(fullVersions[0]).toBe(fullVersions[1]);
    }
    const c03IntakeHashes: string[] = [];
    const c03IntakeVersions: string[] = [];
    for (const budget of [{}, { allowCallbackRespond: true, allowCallbackHttpStatic: true }]) {
      const { service, dispatch: bindChild, exec, prepare } = await capControl({ mode: 'local-docker', callback: { policy: 'allowed' } }, budget);
      expect(service.callbackSnapshot()).toMatchObject({ status: 'available', backend: null });
      expect(service.callbackSnapshot()).not.toHaveProperty('capabilities');
      const intake = await prepare('root', { placement: 'chat.message', messageID: 'm-root' });
      expect(intake.body.intake).not.toHaveProperty('callback_capabilities');
      expect(intake.body.intake.callback).toEqual({ status: 'available', returnPath: 'unknown', backend: null, allowRespond: false, httpStatic: false });
      c03IntakeHashes.push(digest(intake.body.intake));
      c03IntakeVersions.push(intake.version);
      const digestReply = await exec('root', 'progress.read', { limit: 5 }) as Record<string, any>;
      expect(digestReply).not.toHaveProperty('callbackCapabilities');
      expect(digestReply.channels.challenges.web.callback).not.toHaveProperty('tcpModes');
      expect(digestReply.channels.challenges.web.callback).not.toHaveProperty('httpModes');
      expect(service.channelCapabilities(undefined, 'web').challenge!.callback).not.toHaveProperty('tcpModes');
      expect(service.channelCapabilities(undefined, 'web').challenge!.callback).not.toHaveProperty('httpModes');
      await bindChild('ds', 'domain-solver', 'web');
      const full = await prepare('ds', { placement: 'chat.message', messageID: 'm-ds' });
      expect(full.body.state).not.toHaveProperty('callback_capabilities');
    }
    expect(c03IntakeHashes[0]).toBe(c03IntakeHashes[1]);
    expect(c03IntakeVersions[0]).toBe(c03IntakeVersions[1]);
    nowSpy.mockRestore();
  });
});
