// G §4.7 through ControlService: real HTTP refusals on a local port, an injected clock and probe, the audit, the Coordinator header and run metadata.
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import type { ReachabilityProbe } from '../../apps/launcher/src/target-reachability.js';

const servers: Server[] = [];
const services: ControlService[] = [];
const stores: ExperienceStore[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map(s => s.stopAll('test end')));
  for (const store of stores.splice(0)) store.close();
  for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); }
});

async function listen(port = 0): Promise<{ server: Server; port: number }> {
  const server = createServer((_q, res) => res.end('ok'));
  servers.push(server);
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', () => resolve()));
  return { server, port: (server.address() as AddressInfo).port };
}
const shutdown = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

async function fixture(target: string, budget: Record<string, number> = {}, probe?: ReachabilityProbe | 'real') {
  const root = await mkdtemp(join(tmpdir(), 'target-unreachable-'));
  const materialsDir = join(root, 'X', 'materials');
  await mkdir(materialsDir, { recursive: true });
  const { hostname, port } = new URL(target);
  const challenges = [{ id: 'X', title: null, target: { protocol: 'http' as const, url: target, host: hostname, port: Number(port) }, reachability: null, materials: [], materialsDir }];
  const workdir = join(root, 'opencode'); await mkdir(workdir, { recursive: true });
  const skillRoot = join(workdir, 'config/opencode/skills'); await mkdir(skillRoot, { recursive: true });
  const experienceStore = new ExperienceStore(join(root, 'experience.sqlite')); stores.push(experienceStore);
  const roles = new Map<string, string>();
  const client = { session: {
    get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root', agent: roles.get(sessionID) } }),
    children: async () => ({ data: [] }), abort: async () => ({ data: true }), messages: async () => ({ data: [] }),
  } };
  const clock = { now: Date.now() };
  const probes: Array<{ host: string; port: number; timeoutMs: number }> = [];
  const service = new ControlService({ runId: 'unreachable', client: client as never, budget: { maxModelCalls: 1000, maxObservableTokens: 1e9, ...budget },
    expiresAt: Date.now() + 3_600_000, workdir, skillRoot, challenges, experienceStore, context: { index: 'summary', workbook: true },
    targetClock: () => clock.now,
    // a recheck takes some real time, so the refusal that triggers it is returned before the fact exists
    ...(probe === 'real' ? {} : { targetProbe: probe ?? (async (host, probePort, timeoutMs) => {
      probes.push({ host, port: probePort, timeoutMs }); await new Promise(r => setTimeout(r, 20)); return { reachable: false, error: 'ECONNREFUSED' }; }) }) });
  services.push(service); service.bindRoot('root');
  let n = 0;
  const exec = (sid: string, tool: string, args: object = {}) => service.handle(sid, 'tool.execute', { tool, args, callID: `c${++n}` });
  roles.set('solver', 'domain-solver');
  await exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
  await service.handle('root', 'tool.before', { tool: 'task', callID: 'dispatch-solver', args: { subagent_type: 'domain-solver', background: true } });
  await service.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-solver', metadata: { sessionId: 'solver' }, output: 'running' });
  await service.handle('solver', 'chat.message', { agent: 'domain-solver' });
  let message = 0;
  const coordinator = async (visibleVersion?: string) => {
    const reply = await service.handle('root', 'context.prepare', { messageID: `m${++message}`, placement: 'chat.message', ...(visibleVersion ? { visibleVersion } : {}) }) as { text?: string; version: string; unchanged?: true };
    return { ...reply, payload: reply.text ? JSON.parse(reply.text.slice(reply.text.indexOf('\n') + 1)) : undefined };
  };
  return { service, exec, clock, probes, coordinator };
}

const unreachableRecords = (service: ControlService) => service.audit.filter(r => r.op === 'target.unreachable');
const settle = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10)); };

describe('G §4.7 target unreachable through the control service', () => {
  it('establishes the fact after 10 refusals over 5 minutes plus a failed recheck, then clears it on a response', async () => {
    const live = await listen();
    const origin = `http://127.0.0.1:${live.port}`;
    const { service, exec, clock, probes, coordinator } = await fixture(origin);
    await exec('solver', 'http.request', { url: origin + '/' });
    const before = await coordinator();
    expect(before.payload.workbook.challenges[0]).not.toHaveProperty('target_unreachable');
    await shutdown(live.server);

    const refused = () => expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toHaveProperty('message', 'denied: connection refused');
    const firstSeenAt = clock.now;
    for (let i = 0; i < 9; i++) { await refused(); clock.now += 40_000; }
    expect(probes).toEqual([]);
    expect(unreachableRecords(service)).toEqual([]);
    await refused(); // the 10th refusal, 360 s after the first
    await settle(() => unreachableRecords(service).length > 0);
    expect(probes).toEqual([{ host: '127.0.0.1', port: live.port, timeoutMs: 3000 }]);
    const [established] = unreachableRecords(service);
    expect(established).toMatchObject({ allow: true, sessionID: 'solver', challengeId: 'X',
      detail: { state: 'established', challenge: 'X', origin, count: 10, firstSeenAt, confirmedAt: clock.now } });
    expect(service.targetUnreachableSnapshot()).toEqual({ X: { origin, firstSeenAt, count: 10, confirmedAt: clock.now, clearedAt: null, active: true } });

    // the Coordinator header carries the fact once, as a header change
    const during = await coordinator(before.version);
    expect(during.payload).toMatchObject({ mode: 'delta', base_version: before.version, workbook: { challenges: [{ challenge: 'X',
      target_unreachable: { origin, first_seen_at: new Date(firstSeenAt).toISOString(), count: 10, confirmed_at: new Date(clock.now).toISOString() } }] } });
    expect(await coordinator(during.version)).toMatchObject({ unchanged: true, version: during.version });

    // later refusals carry the hand-back hint; the audit keeps the bare reason
    const hint = `denied: connection refused. the target port has refused connections since ${new Date(firstSeenAt).toISOString()}; hand back to the Coordinator.`;
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toHaveProperty('message', hint);
    expect(service.audit.filter(r => !r.allow && r.reason === 'denied: connection refused').length).toBeGreaterThan(10);
    expect(unreachableRecords(service)).toHaveLength(1);
    expect(probes).toHaveLength(1);

    // the port listens again: the first response clears the fact
    clock.now += 60_000;
    const again = await listen(live.port);
    expect(again.port).toBe(live.port);
    await expect(exec('solver', 'http.request', { url: origin + '/' })).resolves.toMatchObject({ status: 200 });
    const records = unreachableRecords(service);
    expect(records.map(r => (r.detail as { state: string }).state)).toEqual(['established', 'cleared']);
    expect(records[1]!.detail).toMatchObject({ state: 'cleared', origin, count: 10, firstSeenAt, clearedAt: clock.now });
    expect(service.targetUnreachableSnapshot()).toEqual({ X: { origin, firstSeenAt, count: 10, confirmedAt: expect.any(Number), clearedAt: clock.now, active: false } });
    const after = await coordinator(during.version);
    expect(after.payload.mode).toBe('delta');
    expect(after.payload.workbook.challenges).toHaveLength(1);
    expect(after.payload.workbook.challenges[0]).not.toHaveProperty('target_unreachable');
  });

  it('does not establish the fact when the recheck connects, and does not probe below the threshold or span', async () => {
    const live = await listen();
    const origin = `http://127.0.0.1:${live.port}`;
    const probes: number[] = [];
    const { service, exec, clock } = await fixture(origin, {}, async () => { probes.push(1); return { reachable: true }; });
    await shutdown(live.server);
    for (let i = 0; i < 12; i++) await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused');
    expect(probes).toEqual([]); // 12 refusals but no time has passed
    clock.now += 301_000;
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused');
    await settle(() => probes.length > 0);
    expect(probes).toEqual([1]);
    expect(unreachableRecords(service)).toEqual([]);
    expect(service.targetUnreachableSnapshot()).toEqual({});
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toHaveProperty('message', 'denied: connection refused');
  });

  it('judges nothing when the threshold is 0, and leaves other transport results unclassified as unreachable', async () => {
    const live = await listen();
    const origin = `http://127.0.0.1:${live.port}`;
    const { service, exec, clock, probes } = await fixture(origin, { targetUnreachableRefusals: 0 });
    await shutdown(live.server);
    for (let i = 0; i < 15; i++) { await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused'); clock.now += 60_000; }
    expect(probes).toEqual([]);
    expect(unreachableRecords(service)).toEqual([]);
    expect(service.httpLedgerSnapshot().challenges[0]!.calls.results).toEqual({ 'connection refused': 15 });
  });

  it('rechecks with the real TCP connect by default', async () => {
    const live = await listen();
    const origin = `http://127.0.0.1:${live.port}`;
    const { service, exec, clock } = await fixture(origin, { targetUnreachableRefusals: 2, targetUnreachableSpanMs: 1000 }, 'real');
    await shutdown(live.server);
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused');
    clock.now += 2000;
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused');
    await settle(() => unreachableRecords(service).length > 0);
    expect(unreachableRecords(service)[0]!.detail).toMatchObject({ state: 'established', origin, count: 2 });
  });

  it('rejects invalid thresholds at construction', async () => {
    for (const [key, value] of [['targetUnreachableRefusals', -1], ['targetUnreachableRefusals', 1.5], ['targetUnreachableSpanMs', 0], ['targetUnreachableSpanMs', 2.5]] as const) {
      await expect(fixture('http://127.0.0.1:9', { [key]: value })).rejects.toThrow('invalid target unreachable');
    }
  });
});

describe('G §4.7 release profile fields', () => {
  it('accepts a non-negative integer threshold (0 turns it off) and a positive integer span, and rejects anything else', async () => {
    const base = JSON.parse(await readFile('config/release-profile.m1-opencode.example.json', 'utf8'));
    const path = join(await mkdtemp(join(tmpdir(), 'target-unreachable-profile-')), 'profile.json');
    const load = async (budget: Record<string, unknown>) => {
      await writeFile(path, JSON.stringify({ ...base, budget: { ...base.budget, ...budget } }));
      return loadReleaseProfile(path);
    };
    await expect(load({})).resolves.toBeDefined();
    for (const valid of [{ targetUnreachableRefusals: 0 }, { targetUnreachableRefusals: 25, targetUnreachableSpanMs: 1 }, { targetUnreachableSpanMs: Number.MAX_SAFE_INTEGER }]) {
      await expect(load(valid)).resolves.toMatchObject({ budget: valid });
    }
    for (const [key, values] of Object.entries({
      targetUnreachableRefusals: [-1, 1.5, '10', null, Number.MAX_SAFE_INTEGER + 1],
      targetUnreachableSpanMs: [0, -1, 0.5, '300000', null]
    })) {
      for (const value of values) await expect(load({ [key]: value })).rejects.toThrow(`invalid budget.${key}`);
    }
  });

  it('declares the same fields in the JSON schema', async () => {
    const schema = JSON.parse(await readFile('config/release-profile.schema.json', 'utf8'));
    expect(schema.properties.budget.properties).toMatchObject({
      targetUnreachableRefusals: { type: 'integer', minimum: 0 },
      targetUnreachableSpanMs: { type: 'integer', minimum: 1 }
    });
  });
});

describe('G §4.7 stop attribution', () => {
  const python = spawnSync('python3', ['--version']).status === 0;
  const ROOT = 'root';
  const base = [
    { seq: 1, at: 1000, sessionID: ROOT, role: 'coordinator', op: 'dispatch.register', allow: true, detail: { role: 'domain-solver' } },
    { seq: 2, at: 2000, sessionID: 'solver', role: 'domain-solver', challengeId: 'X', op: 'tool.settled', allow: true, detail: { result: 'connection refused' } }
  ];
  const fact = (seq: number, state: string, challenge = 'X') => ({ seq, at: seq * 1000, sessionID: 'solver', role: 'domain-solver', challengeId: challenge, op: 'target.unreachable', allow: true,
    detail: { state, challenge, origin: 'http://t', count: 10, firstSeenAt: 1, confirmedAt: 2 } });
  const stop = (seq: number) => ({ seq, at: seq * 1000, sessionID: ROOT, role: 'coordinator', op: 'progress.note', allow: true, detail: { route: 'stop_and_report' } });
  const attribution = (audit: unknown[]) => {
    const code = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('common', 'tests/manual/_candidate_common.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.stop_attribution(json.load(sys.stdin), 'root', None)))`;
    const run = spawnSync('python3', ['-I', '-c', code], { input: JSON.stringify(audit), encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout);
  };

  it.skipIf(!python)('marks target_unreachable only when the fact still held at the final stop note', () => {
    expect(attribution([...base, fact(3, 'established'), stop(4)]).target_unreachable)
      .toEqual({ seq: 3, at: 3000, role: 'host', challenges: ['X'] });
    expect(attribution([...base, fact(3, 'established'), fact(4, 'cleared'), stop(5)]).target_unreachable).toBeNull();
    expect(attribution([...base, stop(3)]).target_unreachable).toBeNull();
    // a fact established after the note does not count, and no stop note means no attribution
    expect(attribution([...base, stop(3), fact(4, 'established')]).target_unreachable).toBeNull();
    expect(attribution([...base, fact(3, 'established')]).target_unreachable).toBeNull();
  });

  it.skipIf(!python)('keeps the host stop reasons unchanged and judges each challenge by its own last event', () => {
    const audit = [...base, fact(3, 'established', 'X'), fact(4, 'established', 'Y'), fact(5, 'cleared', 'X'), stop(6),
      { seq: 7, at: 7000, sessionID: ROOT, op: 'stop_marked', allow: true, detail: { reason: 'completed' } }];
    const result = attribution(audit);
    expect(result.target_unreachable).toEqual({ seq: 4, at: 4000, role: 'host', challenges: ['Y'] });
    expect(result.stop_marked).toEqual({ seq: 7, at: 7000, role: 'host', reason: 'completed' });
    expect(attribution([...base, stop(3), { seq: 4, at: 4000, sessionID: ROOT, op: 'stop_marked', allow: true, detail: { reason: 'target_unreachable' } }]).stop_marked)
      .toEqual({ seq: 4, at: 4000, role: 'host', reason: null });
  });
});
