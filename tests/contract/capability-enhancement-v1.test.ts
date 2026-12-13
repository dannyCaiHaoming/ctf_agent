import { afterEach, describe, expect, it } from 'vitest';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CallbackManager, type CallbackBackend } from '../../apps/launcher/src/callback-tools.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import {
  WorkspaceRefused, listWorkspace, readWorkspace, searchWorkspace, writeWorkspace, type WorkspaceRoots
} from '../../apps/launcher/src/workspace-tools.js';

// 自主求解能力增強設計 v1（docs/superpowers/specs/2026-12-13-design-v1-autonomous-solving-capability-enhancement.md）
// CAP-1：宿主 callback 能力真值（allowRespond／httpStatic）在 availability()／snapshot() 與四個讀取入口一致投影；
// CAP-2：workspace.list／workspace.search 接受單一尾斜線目錄，檔案工具維持拒絕。
// 合成資料與保留位址；無模型、無容器、不開監聽。fixture 通過只證明工程鏈路，不證明真實模型行為。

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

class FakeBackend implements CallbackBackend {
  async createChannel() { return { token: 'tok-1', url: 'http://192.0.2.10:1/tok-1', host: '192.0.2.10', port: 1 }; }
  async pollChannel(input: { cursor: number }) { return { events: [], nextCursor: input.cursor, totalEvents: 0, droppedEvents: 0, closed: false }; }
  async closeChannel() { return { totalEvents: 0, droppedEvents: 0 }; }
  async closeAll() { return { cleanupUnknown: false, channelStats: {} }; }
}

const local = { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'unknown' } as const;
const remote = { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://192.0.2.10:9', returnPath: 'unknown' } as const;
const COMPACT_KEYS = ['backend', 'returnPath', 'status'];
const AVAILABLE_LOCAL_KEYS = ['advertiseScope', 'allowRespond', 'backend', 'httpStatic', 'returnPath', 'status'];

describe('CAP-1 CallbackManager capability truth', () => {
  it('keeps the compact three-field shape for disabled and prohibited even when both opt-ins are set', () => {
    for (const [policy, status] of [['disabled', 'unconfigured'], ['prohibited', 'prohibited']] as const) {
      const manager = new CallbackManager({ config: { policy } as never, backend: new FakeBackend(), deploymentMode: 'local-docker',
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
        const manager = new CallbackManager({ config: local as never, backend: new FakeBackend(), deploymentMode: 'local-docker',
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
    const plain = new CallbackManager({ config: local as never, backend: new FakeBackend() });
    expect(plain.availability()).toMatchObject({ allowRespond: false, httpStatic: false });
    const implicit = new CallbackManager({ config: local as never, backend: new FakeBackend(), allowRespond: true, allowHttpStatic: true });
    expect(implicit.availability()).toMatchObject({ allowRespond: true, httpStatic: false });
  });

  it('reports both false for a remote endpoint, which refuses static responses', () => {
    const manager = new CallbackManager({ config: remote as never, backend: new FakeBackend(), deploymentMode: 'local-docker',
      allowRespond: true, allowHttpStatic: true });
    expect(manager.availability()).toEqual({ status: 'available', returnPath: 'unknown', backend: 'remote-http-oast', allowRespond: false, httpStatic: false });
    expect(manager.respondEnabled()).toBe(false);
    expect(manager.httpStaticEnabled()).toBe(false);
    expect(manager.snapshot()).toMatchObject({ allowRespond: false, httpStatic: false });
  });
});

const HEADER = '[CTF investigation context]\n';

async function createControlFixture(deployment: unknown, budget: Record<string, unknown>) {
  const dir = await tempDir('cap-v1-ctrl-');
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
    runId: 'run-cap-v1',
    client: client as never,
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, ...budget } as never,
    expiresAt: Date.now() + 600_000,
    workdir,
    skillRoot,
    challenges: [{ id: 'web', title: 'web', target: null, reachability: null, materials: [], materialsDir }] as never,
    experienceStore,
    redactions: [],
    deployment: deployment as never,
    callbackBackend: new FakeBackend(),
    maxConcurrentSolversPerChallenge: 0
  });
  cleanups.push(async () => { await service.stopAll('test end'); experienceStore.close(); });
  service.bindRoot('root');
  let seq = 0;
  const bindChild = async (sessionID: string, role: string, challenge?: string) => {
    roles.set(sessionID, role);
    if (challenge) await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role, challenge } });
    await service.handle('root', 'tool.before', { tool: 'task', callID: `disp-${sessionID}`, args: { subagent_type: role, background: true } });
    await service.handle('root', 'tool.after', { tool: 'task', callID: `disp-${sessionID}`, metadata: { sessionId: sessionID }, output: 'running' });
    await service.handle(sessionID, 'chat.message', { agent: role });
  };
  // Engineer has no challenge.assign route; bind it directly to the same challenge.
  const bindDirect = (sessionID: string, role: string) => {
    roles.set(sessionID, role);
    service.bindings.set(sessionID, { sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 600_000,
      state: 'active', boundAt: Date.now(), challengeId: 'web' } as never);
  };
  const exec = async (sessionID: string, tool: string, args: Record<string, unknown> = {}) => {
    const callID = `call-${++seq}`;
    await service.handle(sessionID, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID, args });
    return service.handle(sessionID, 'tool.execute', { tool, callID, args });
  };
  const prepare = async (sessionID: string, input: Record<string, unknown>) => {
    const res = await service.handle(sessionID, 'context.prepare', input) as { text: string; version: string };
    expect(res.text.startsWith(HEADER)).toBe(true);
    return { version: res.version, body: JSON.parse(res.text.slice(HEADER.length)) };
  };
  return { service, experienceStore, bindChild, bindDirect, exec, prepare };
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
      const { service, bindChild, exec, prepare } = await createControlFixture({ mode: 'local-docker', callback: local }, budget);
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
    const { bindChild, exec, prepare } = await createControlFixture({ mode: 'local-docker', callback: local }, {});
    await bindChild('ds', 'domain-solver', 'web');
    const { body } = await prepare('ds', { placement: 'chat.message', messageID: 'm-ds' });
    expect(body.state.callback).toMatchObject({ allowRespond: false, httpStatic: false });
    await expect(exec('ds', 'callback.create', { protocol: 'tcp', responses: [Buffer.from('synthetic').toString('base64')] }))
      .rejects.toThrow('callback respond disabled');
    await expect(exec('ds', 'callback.create', { protocol: 'http', http_response: { status: 200, content_type: 'text/plain',
      body_base64: Buffer.from('synthetic').toString('base64') } })).rejects.toThrow('callback http static disabled');
  });

  it('adds state.callback for recon and domain-solver only, and does not resend it in a delta', async () => {
    const { experienceStore, bindChild, bindDirect, prepare } = await createControlFixture({ mode: 'local-docker', callback: local },
      { allowCallbackRespond: true, allowCallbackHttpStatic: true });
    const expected = { status: 'available', returnPath: 'unknown', backend: 'local-listener', advertiseScope: 'loopback', allowRespond: true, httpStatic: true };

    bindDirect('eng', 'engineer');
    const engineer = await prepare('eng', { placement: 'chat.message', messageID: 'm-eng' });
    expect(engineer.body.mode).toBe('full');
    expect(engineer.body.state).toBeDefined();
    expect(engineer.body.state).not.toHaveProperty('callback');

    bindDirect('rc', 'recon');
    const recon = await prepare('rc', { placement: 'chat.message', messageID: 'm-rc' });
    expect(recon.body.state.callback).toEqual(expected);

    await bindChild('ds', 'domain-solver', 'web');
    const full = await prepare('ds', { placement: 'chat.message', messageID: 'm-ds' });
    expect(full.body.state.callback).toEqual(expected);
    experienceStore.note({ run: 'run-cap-v1', challenge: 'web', session: 'ds', role: 'domain-solver', call: 'f1', message: 'm1' },
      { slot: 'facts', text: 'synthetic fact' }, () => true);
    const delta = await prepare('ds', { placement: 'tool.execute.after', callID: 'c-ds', visibleVersion: full.version });
    expect(delta.body.mode).toBe('delta');
    expect(delta.version).not.toBe(full.version);
    expect(delta.body.state ?? {}).not.toHaveProperty('callback');
  });
});

describe('CAP-2 directory tools accept one trailing slash', () => {
  async function fixture() {
    const base = await tempDir('cap-v1-ws-');
    const root = join(base, 'ws');
    const roots: WorkspaceRoots = { materialsDir: join(root, 'materials'), workDir: join(root, 'work'), publishedDir: join(root, 'published') };
    for (const dir of ['materials', 'work', 'published']) await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, 'materials', 'brief.txt'), 'synthetic needle in materials\n');
    await writeFile(join(root, 'work', 'real.txt'), 'synthetic needle in work\n');
    await mkdir(join(root, 'work', 'sub'));
    await writeFile(join(root, 'work', 'sub', 'f.txt'), 'synthetic needle in sub\n');
    await writeFile(join(root, 'published', 'p.txt'), 'synthetic needle in published\n');
    await mkdir(join(base, 'linked'));
    await writeFile(join(base, 'linked', 'x.txt'), 'synthetic needle outside\n');
    await symlink(join(base, 'linked'), join(root, 'work', 'dirlink'));
    return roots;
  }
  const refused = expect.objectContaining({ code: 'workspace path' });
  const published = [{ path: 'published/abc.bin', bytes: Buffer.from('synthetic needle in ref\n') }];

  it('lists materials/, work/, work/sub/ and published/ with normalized paths', async () => {
    const roots = await fixture();
    for (const [input, path] of [['materials/', 'materials'], ['work/', 'work'], ['work/sub/', 'work/sub'], ['published/', 'published']]) {
      const slashed = await listWorkspace(roots, { path: input });
      expect(slashed.path, input).toBe(path);
      expect(slashed, input).toEqual(await listWorkspace(roots, { path }));
    }
  });

  it('searches materials/, work/, work/sub/ and published/ with normalized paths', async () => {
    const roots = await fixture();
    for (const [input, path] of [['materials/', 'materials'], ['work/', 'work'], ['work/sub/', 'work/sub'], ['published/', 'published']]) {
      const slashed = await searchWorkspace(roots, { path: input, needle: 'needle' });
      expect(slashed.path, input).toBe(path);
      expect(slashed.matches.length, input).toBeGreaterThan(0);
      expect(slashed, input).toEqual(await searchWorkspace(roots, { path, needle: 'needle' }));
    }
    const refs = await searchWorkspace(roots, { path: 'published/', needle: 'needle' }, published);
    expect(refs.path).toBe('published');
    expect(refs.matches.map(m => m.path)).toEqual(['published/abc.bin']);
  });

  it('refuses //, /, materials//, file trailing slashes, published ref trailing slashes and symlinked dirs', async () => {
    const roots = await fixture();
    for (const path of ['//', '/', 'materials//', 'materials/brief.txt/', 'work/real.txt/', 'work/dirlink/', 'work/dirlink', './', '../', 'work/../', 'other/']) {
      await expect(listWorkspace(roots, { path }), path).rejects.toEqual(refused);
      await expect(searchWorkspace(roots, { path, needle: 'needle' }), path).rejects.toEqual(refused);
    }
    await expect(searchWorkspace(roots, { path: 'published/abc.bin/', needle: 'needle' }, published)).rejects.toEqual(refused);
    await expect(searchWorkspace(roots, { path: 'published/abc.bin', needle: 'needle' }, published)).resolves.toMatchObject({ path: 'published/abc.bin' });
    await expect(searchWorkspace(roots, { path: 'materials/brief.txt', needle: 'needle' })).resolves.toMatchObject({ path: 'materials/brief.txt' });
  });

  it('keeps file tools refusing any trailing slash', async () => {
    const roots = await fixture();
    await expect(readWorkspace(roots, { path: 'work/' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(readWorkspace(roots, { path: 'work/real.txt/' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(writeWorkspace(roots, { path: 'work/', content: 'synthetic' })).rejects.toBeInstanceOf(WorkspaceRefused);
    await expect(writeWorkspace(roots, { path: 'work/new.txt/', content: 'synthetic' })).rejects.toBeInstanceOf(WorkspaceRefused);
  });
});
