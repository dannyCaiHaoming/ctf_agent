import { afterEach, describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LocalPassiveCallbackBackend, type CallbackBackend } from '../../apps/launcher/src/callback-tools.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';

// r33: a fresh domain-solver dispatch closes the leftover open callbacks of ended, superseded domain-solver sessions
// of the same challenge, so they no longer hold the challenge active cap. Synthetic data, loopback listeners only;
// no model, no container.

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const f of cleanups.splice(0).reverse()) await f();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const localAllowed = { policy: 'allowed' as const, backend: 'local-listener' as const, bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };

/** Delegates to a real loopback backend; `closeChannel` hangs forever for tokens in `hang`. */
class Hanging implements CallbackBackend {
  readonly hang = new Set<string>();
  constructor(readonly inner: CallbackBackend) {}
  createChannel(input: Parameters<CallbackBackend['createChannel']>[0]) { return this.inner.createChannel(input); }
  pollChannel(input: Parameters<CallbackBackend['pollChannel']>[0]) { return this.inner.pollChannel(input); }
  closeChannel(token: string) { return this.hang.has(token) ? new Promise<never>(() => undefined) : this.inner.closeChannel(token); }
  closeAll() { return this.inner.closeAll(); }
}

async function fixture(options: { maxSolvers?: number; callbackBackend?: CallbackBackend } = {}) {
  const dir = await tempDir('r33-ctrl-');
  const challenges = [];
  for (const id of ['x', 'y']) {
    const materialsDir = join(dir, 'workspace', id, 'materials');
    await mkdir(materialsDir, { recursive: true });
    await writeFile(join(materialsDir, 'statement.md'), 'synthetic statement');
    challenges.push({ id, title: id, target: null, reachability: null, materials: [], materialsDir });
  }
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
    runId: 'run-r33',
    client: client as never,
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, callbackMaxActivePerSession: 6 } as never,
    expiresAt: Date.now() + 600_000,
    workdir,
    skillRoot,
    challenges: challenges as never,
    experienceStore,
    redactions: [],
    deployment: { mode: 'local-docker', callback: localAllowed } as never,
    ...(options.callbackBackend ? { callbackBackend: options.callbackBackend } : {}),
    maxConcurrentSolversPerChallenge: options.maxSolvers ?? 1
  });
  cleanups.push(async () => { await service.stopAll('test end'); experienceStore.close(); });
  service.bindRoot('root');
  let seq = 0;

  /** Declares the challenge and opens a fresh background dispatch; returns the `tool.before` result. */
  const dispatchNew = async (sessionID: string, challenge: string, role = 'domain-solver') => {
    roles.set(sessionID, role);
    await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role, challenge } });
    const before = await service.handle('root', 'tool.before', { tool: 'task', callID: `disp-${sessionID}`, args: { subagent_type: role, background: true } });
    await service.handle('root', 'tool.after', { tool: 'task', callID: `disp-${sessionID}`, metadata: { sessionId: sessionID }, output: 'running' });
    await service.handle(sessionID, 'chat.message', { agent: role });
    return before;
  };
  /** Ordinary end of a background execution: the native synthetic completion notice reaches the Coordinator. */
  const complete = async (sessionID: string) => {
    const e = service.executionSnapshot().find(x => x.childID === sessionID && (x.state === 'starting' || x.state === 'running'))!;
    expect(e).toBeDefined();
    await service.handle('root', 'chat.message', { agent: 'coordinator', messageID: `notice-${++seq}`, parts: [{ type: 'text', synthetic: true,
      text: `<task id="${sessionID}" state="completed">\n<summary>Background task completed: [ctf:${e.ref}]</summary>` }] });
    expect(service.executionSnapshot().find(x => x.ref === e.ref)!.state).toBe('completed');
  };
  const create = async (sessionID: string, args: Record<string, unknown> = { protocol: 'tcp' }) => {
    const callID = `call-${++seq}`;
    await service.handle(sessionID, 'tool.before', { tool: 'ctf_callback_create', callID, args });
    return service.handle(sessionID, 'tool.execute', { tool: 'callback.create', callID, args }) as Promise<{ channel: string }>;
  };
  const channelsOf = (sessionID: string) => service.callbackSnapshot().channels.filter(c => c.sessionID === sessionID);
  return { service, dispatchNew, complete, create, channelsOf };
}

describe('r33 reclaim of superseded domain-solver callbacks', () => {
  it('a fresh same-challenge solver dispatch closes the ended solver channels before tool.before returns and frees the challenge active cap', async () => {
    const { service, dispatchNew, complete, create, channelsOf } = await fixture();
    await dispatchNew('s1', 'x');
    for (let i = 0; i < 6; i++) await create('s1', { protocol: i % 2 ? 'http' : 'tcp' });
    expect(channelsOf('s1').filter(c => c.open)).toHaveLength(6);
    await complete('s1');
    // Ending alone does not close them (no task.stop).
    expect(channelsOf('s1').every(c => c.open)).toBe(true);

    await dispatchNew('s2', 'x');
    const closed = channelsOf('s1');
    expect(closed).toHaveLength(6);
    for (const c of closed) { expect(c.open).toBe(false); expect(c.closedAt).toEqual(expect.any(String)); }

    for (let i = 0; i < 6; i++) await expect(create('s2')).resolves.toMatchObject({ protocol: 'tcp' });
    expect(channelsOf('s2').filter(c => c.open)).toHaveLength(6);
    // Cumulative records of S1 are kept, not reset; the challenge now counts 12 creations.
    expect(channelsOf('s1')).toHaveLength(6);
    expect(service.callbackSnapshot().channels.filter(c => c.challengeId === 'x')).toHaveLength(12);
    expect(service.callbackSnapshot().limits.active.challenge).toBe(8);
  });

  it('control: without a fresh dispatch the ended solver channels keep the challenge active cap occupied', async () => {
    const { dispatchNew, complete, create } = await fixture({ maxSolvers: 0 });
    await dispatchNew('s1', 'x');
    for (let i = 0; i < 6; i++) await create('s1');
    await complete('s1');
    await dispatchNew('r1', 'x', 'recon');
    await create('r1'); await create('r1');
    await expect(create('r1')).rejects.toThrow('callback challenge active limit');
  });

  it('resuming the ended solver with task_id leaves its channels open', async () => {
    const { service, dispatchNew, complete, create, channelsOf } = await fixture();
    await dispatchNew('s1', 'x');
    for (let i = 0; i < 3; i++) await create('s1');
    await complete('s1');
    const before = await service.handle('root', 'tool.before', { tool: 'task', callID: 'resume-s1', args: { subagent_type: 'domain-solver', task_id: 's1', background: true } });
    expect(before).toMatchObject({ allowed: true });
    expect(channelsOf('s1')).toHaveLength(3);
    expect(channelsOf('s1').every(c => c.open && c.closedAt === null)).toBe(true);
  });

  it('other challenges and non-solver roles are untouched', async () => {
    const { dispatchNew, complete, create, channelsOf } = await fixture({ maxSolvers: 0 });
    await dispatchNew('sy', 'y');
    for (let i = 0; i < 2; i++) await create('sy');
    await complete('sy');
    await dispatchNew('rx', 'x', 'recon');
    for (let i = 0; i < 2; i++) await create('rx');
    await complete('rx');

    await dispatchNew('sx', 'x');
    expect(channelsOf('sy').every(c => c.open)).toBe(true);
    expect(channelsOf('rx').every(c => c.open)).toBe(true);
    expect(channelsOf('sy')).toHaveLength(2);
    expect(channelsOf('rx')).toHaveLength(2);
  });

  it('with two concurrent solvers allowed, only ended sessions are reclaimed, never a running same-challenge solver', async () => {
    const { dispatchNew, complete, create, channelsOf } = await fixture({ maxSolvers: 2 });
    await dispatchNew('old', 'x');
    for (let i = 0; i < 2; i++) await create('old');
    await complete('old');
    await dispatchNew('live', 'x');
    expect(channelsOf('old').every(c => !c.open && c.closedAt)).toBe(true);
    for (let i = 0; i < 3; i++) await create('live');

    await dispatchNew('next', 'x');
    expect(channelsOf('live')).toHaveLength(3);
    expect(channelsOf('live').every(c => c.open && c.closedAt === null)).toBe(true);
    await create('next');
    expect(channelsOf('next').filter(c => c.open)).toHaveLength(1);
  });

  it('a close that never settles does not hold the fresh dispatch beyond the bounded wait', async () => {
    const local = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' });
    cleanups.push(() => local.closeAll());
    const hanging = new Hanging(local);
    const { service, dispatchNew, complete, create, channelsOf } = await fixture({ callbackBackend: hanging });
    await dispatchNew('s1', 'x');
    await create('s1'); await create('s1');
    const tokens = (service as unknown as { callbacks: { channels: Map<string, { token: string }> } }).callbacks.channels;
    for (const record of tokens.values()) hanging.hang.add(record.token);
    await complete('s1');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const pending = dispatchNew('s2', 'x').then(r => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(3900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    await expect(pending).resolves.toMatchObject({ allowed: true, taskDescription: expect.stringMatching(/^\[ctf:/) });
    expect(settled).toBe(true);
    // The hung close is not reported as closed.
    expect(channelsOf('s1').every(c => c.open)).toBe(true);
    for (const record of tokens.values()) hanging.hang.delete(record.token);
  });
});
