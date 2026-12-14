import { afterEach, describe, expect, it, vi } from 'vitest';
import { tool } from '@opencode-ai/plugin/tool';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({
  ...await importOriginal<object>(),
  startManagedOpenCode: fakeBridge.start
}));

import { CallbackManager, LocalPassiveCallbackBackend } from '../../apps/launcher/src/callback-tools.js';
import { MAX_BODY_BYTES, startControlRpc } from '../../apps/launcher/src/control-rpc.js';
import { ControlService, PRODUCT_DISABLED_ROLES } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { CookieJar, createHttpTools, HttpRefused } from '../../apps/launcher/src/http-tools.js';
import { launch, parseLaunchArgs } from '../../apps/launcher/src/launch.js';
import { previewTextOrHex } from '../../apps/launcher/src/preview.js';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { createCtfAgentHooks } from '../../apps/opencode-plugin/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  fakeBridge.start.mockReset();
  delete process.env.SYNTH_PROVIDER_KEY;
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function listenHttp(handler: RequestListener): Promise<{ origin: string; port: number }> {
  const server = createServer(handler);
  await new Promise<void>(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
  cleanups.push(() => new Promise<void>(done => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  const port = (server.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, port };
}

async function makeControlFixture(options: {
  target?: string;
  extraTargets?: string[];
  allowHttpBatch?: boolean;
  disabledRoles?: readonly (typeof PRODUCT_DISABLED_ROLES)[number][];
  withSkills?: Record<string, Record<string, string>>;
} = {}) {
  const root = await makeTempDir('mvp1-audit-');
  const workdir = join(root, 'opencode');
  const skillRoot = join(workdir, 'config', 'opencode', 'skills');
  const materialsDir = join(root, 'workspace', 'X', 'materials');
  const materialsDirY = join(root, 'workspace', 'Y', 'materials');
  await mkdir(workdir, { recursive: true });
  await mkdir(skillRoot, { recursive: true });
  await mkdir(materialsDir, { recursive: true });
  await mkdir(materialsDirY, { recursive: true });

  for (const [skill, refs] of Object.entries(options.withSkills ?? {})) {
    await mkdir(join(skillRoot, skill, 'references'), { recursive: true });
    await writeFile(join(skillRoot, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: Synthetic skill. Second sentence.\n---\n# ${skill}\n`);
    for (const [ref, content] of Object.entries(refs)) {
      await writeFile(join(skillRoot, skill, 'references', `${ref}.md`), content);
    }
  }

  const store = new ExperienceStore(join(root, 'experience.sqlite'), []);
  cleanups.push(() => store.close());
  let service!: ControlService;
  const agents = new Map<string, string>();
  const client = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
      messages: async ({ sessionID }: { sessionID: string }) => ({
        data: sessionID === 'root'
          ? [{
              info: { id: 'dispatches', sessionID: 'root', role: 'user' },
              parts: service.audit
                .filter(r => r.op === 'dispatch.register' && r.allow)
                .map(r => {
                  const callID = (r.detail as { callID: string }).callID;
                  const child = (r.detail as { childID?: string }).childID ?? callID.replace(/^dispatch-/, '');
                  return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: child } } };
                })
            }]
          : []
      }),
      children: async () => ({ data: [] }),
      abort: async () => ({ data: true })
    }
  };
  const primary = options.target
    ? { protocol: 'http' as const, url: options.target, host: '127.0.0.1', port: Number(new URL(options.target).port) }
    : null;
  const extras = (options.extraTargets ?? []).map(u => ({
    protocol: 'http' as const, url: u, host: '127.0.0.1', port: Number(new URL(u).port)
  }));
  service = new ControlService({
    client: client as never,
    runId: 'run-mvp1',
    experienceStore: store,
    workdir,
    skillRoot,
    expiresAt: Date.now() + 120_000,
    disabledRoles: options.disabledRoles,
    budget: {
      maxModelCalls: 100,
      maxObservableTokens: 100_000,
      maxToolJobs: 10,
      ...(options.allowHttpBatch ? { allowHttpBatch: true } : {})
    },
    challenges: [
      { id: 'X', title: null, target: primary, ...(extras.length ? { extraTargets: extras } : {}), reachability: null, materials: [], materialsDir },
      { id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materialsDirY }
    ]
  });
  cleanups.push(() => service.stopAll('test cleanup'));
  service.bindRoot('root');

  let seq = 0;
  const dispatch = async (sessionID: string, role: string, challenge?: string, taskArgs: Record<string, unknown> = {}) => {
    agents.set(sessionID, role);
    if (challenge) {
      await service.handle('root', 'tool.execute', { tool: 'challenge.assign', callID: `assign-${++seq}`, args: { role, challenge } });
    }
    const callID = `dispatch-${sessionID}`;
    await service.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: false, ...taskArgs } });
    await service.handle(sessionID, 'chat.message', { agent: role, messageID: `msg-${++seq}` });
  };
  const callTool = async (sessionID: string, tool: string, args: Record<string, unknown>, callID = `c-${++seq}`) => {
    await service.handle(sessionID, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID, args });
    return service.handle(sessionID, 'tool.execute', { tool, callID, messageID: `m-${seq}`, args }) as Promise<any>;
  };
  return { root, workdir, skillRoot, store, service, dispatch, callTool };
}

describe('MVP-1 §2.2.1: http.batch timeout pass-through & concurrency slots', () => {
  it('passes configured timeout_ms (>15s) to adapter.request and cancels timed-out items cleanly under shared batch budget', async () => {
    const server = await listenHttp((req, res) => {
      if (req.url === '/slow') {
        const timer = setTimeout(() => { if (!res.writableEnded) { res.writeHead(200); res.end('late'); } }, 400);
        req.once('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('fast');
    });
    const { service, dispatch, callTool } = await makeControlFixture({ target: server.origin, allowHttpBatch: true });
    await dispatch('solver-1', 'domain-solver', 'X');

    // Warm up the lazy session HTTP adapter so we can inspect exact timeout pass-through without a 16s real wait.
    await callTool('solver-1', 'http.request', { url: `${server.origin}/fast` });
    const adapter = (service as any).http.get('solver-1') as ReturnType<typeof createHttpTools>;
    const spy = vi.spyOn(adapter, 'request');

    const before = Date.now();
    const res25s = await callTool('solver-1', 'http.batch', {
      requests: [{ url: `${server.origin}/one` }, { url: `${server.origin}/two` }],
      timeout_ms: 25_000
    });
    expect(res25s.results).toHaveLength(2);
    expect(res25s.results.every((r: any) => r.ok === true && r.status === 200)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    for (const [forwardedArgs, op] of spy.mock.calls) {
      expect(forwardedArgs.timeout_ms).toBe(25_000);
      expect(op.deadline).toBeGreaterThanOrEqual(before + 24_000);
    }

    spy.mockRestore();

    // Shared batch deadline still aborts slow items while fast items complete.
    const timed = await callTool('solver-1', 'http.batch', {
      requests: [{ url: `${server.origin}/fast` }, { url: `${server.origin}/slow` }],
      timeout_ms: 120
    });
    expect(timed.results[0]).toMatchObject({ ok: true, status: 200, preview: 'fast' });
    expect(timed.results[1]).toEqual({ ok: false, error: 'timeout' });
  });

  it('counts batchSize httpSlots against the per-challenge 8-slot limit and restores slots on completion', async () => {
    const releasers: Array<() => void> = [];
    let arrived = 0;
    let waitFor8!: () => void;
    const all8Arrived = new Promise<void>(r => { waitFor8 = r; });

    const server = await listenHttp((req, res) => {
      if (req.url?.startsWith('/hold')) {
        arrived++;
        if (arrived === 8) waitFor8();
        const done = () => {
          if (!res.writableEnded) { res.writeHead(200); res.end('ok'); }
        };
        releasers.push(done);
        req.once('close', done);
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    const { dispatch, callTool } = await makeControlFixture({ target: server.origin, allowHttpBatch: true });
    await dispatch('solver-1', 'domain-solver', 'X');

    const batch8 = callTool('solver-1', 'http.batch', {
      requests: Array.from({ length: 8 }, (_, i) => ({ url: `${server.origin}/hold/${i}` })),
      timeout_ms: 5000
    }, 'b8');
    await all8Arrived;

    await expect(callTool('solver-1', 'http.request', { url: `${server.origin}/extra` }, 'single-over'))
      .rejects.toThrow('denied: http limit');
    await expect(callTool('solver-1', 'http.batch', {
      requests: [{ url: `${server.origin}/e1` }, { url: `${server.origin}/e2` }]
    }, 'batch-over')).rejects.toThrow('denied: http limit');

    while (releasers.length) releasers.pop()!();
    const res8 = await batch8;
    expect(res8.results.every((r: any) => r.ok === true)).toBe(true);

    // Recovered after batch settled; now verify partial 6 + 2 = 8 slot accounting.
    await expect(callTool('solver-1', 'http.request', { url: `${server.origin}/ok` }, 'single-after'))
      .resolves.toMatchObject({ status: 200 });

    arrived = 0;
    let waitFor6b!: () => void;
    let waitFor8b!: () => void;
    const all6Arrived = new Promise<void>(r => { waitFor6b = r; });
    const all8Arrived2 = new Promise<void>(r => { waitFor8b = r; });
    const server2 = await listenHttp((req, res) => {
      arrived++;
      if (arrived === 6) waitFor6b();
      if (arrived === 8) waitFor8b();
      const done = () => { if (!res.writableEnded) { res.writeHead(200); res.end('held'); } };
      releasers.push(done);
      req.once('close', done);
    });
    const f2 = await makeControlFixture({ target: server2.origin, allowHttpBatch: true });
    await f2.dispatch('solver-2', 'domain-solver', 'X');
    const batch6 = f2.callTool('solver-2', 'http.batch', {
      requests: Array.from({ length: 6 }, (_, i) => ({ url: `${server2.origin}/b/${i}` })),
      timeout_ms: 5000
    }, 'b6');
    await all6Arrived;

    const r1 = f2.callTool('solver-2', 'http.request', { url: `${server2.origin}/s1`, timeout_ms: 5000 }, 's1');
    const r2 = f2.callTool('solver-2', 'http.request', { url: `${server2.origin}/s2`, timeout_ms: 5000 }, 's2');
    await all8Arrived2;

    await expect(f2.callTool('solver-2', 'http.request', { url: `${server2.origin}/s3` }, 's3'))
      .rejects.toThrow('denied: http limit');
    await expect(f2.callTool('solver-2', 'http.batch', {
      requests: [{ url: `${server2.origin}/s4` }, { url: `${server2.origin}/s5` }]
    }, 'b2-over')).rejects.toThrow('denied: http limit');

    while (releasers.length) releasers.pop()!();
    const [b6Res, r1Res, r2Res] = await Promise.all([batch6, r1, r2]);
    expect(b6Res.results).toHaveLength(6);
    expect(r1Res).toMatchObject({ status: 200 });
    expect(r2Res).toMatchObject({ status: 200 });
  });
});

describe('MVP-1 §2.2.2: CookieJar expiration, paths, redirect hygiene & use_cookies', () => {
  it('handles Max-Age TTL/deletion, Expires precedence, RFC 6265 default paths, and longest-path-first ordering', () => {
    let now = 10_000;
    const jar = new CookieJar(() => now);
    const base = new URL('http://example.test/app/sub/login');

    jar.store(base, ['sid=v1; Max-Age=10', 'root=r1; Path=/', 'admin=a1; Path=/admin', 'dup=root; Path=/', 'dup=admin; Path=/admin']);
    expect(jar.header(new URL('http://example.test/app/sub/next'))).toBe('sid=v1; root=r1; dup=root');
    expect(jar.header(new URL('http://example.test/app/other'))).toBe('root=r1; dup=root');
    expect(jar.header(new URL('http://example.test/admin/panel'))).toBe('admin=a1; dup=admin; root=r1; dup=root');

    // Before TTL expiry (t = 19_999) still present; at t = 20_000 expired & pruned.
    now = 19_999;
    expect(jar.header(new URL('http://example.test/app/sub/'))).toContain('sid=v1');
    now = 20_000;
    expect(jar.header(new URL('http://example.test/app/sub/'))).toBe('root=r1; dup=root');

    // Delete /admin dup with Max-Age=0 without clobbering / dup.
    jar.store(new URL('http://example.test/admin/panel'), ['dup=dead; Path=/admin; Max-Age=0; Expires=Wed, 21 Oct 2099 07:28:00 GMT']);
    expect(jar.header(new URL('http://example.test/admin/panel'))).toBe('admin=a1; root=r1; dup=root');

    // Positive Max-Age takes precedence over a past Expires.
    jar.store(base, ['resilient=ok; Max-Age=5; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
    expect(jar.header(new URL('http://example.test/app/sub'))).toBe('resilient=ok; root=r1; dup=root');

    // Past Expires deletes immediately when Max-Age is absent; negative Max-Age deletes too.
    jar.store(base, ['resilient=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'admin=gone; Path=/admin; Max-Age=-3']);
    expect(jar.header(new URL('http://example.test/admin/panel'))).toBe('root=r1; dup=root');
  });

  it('sanitizes POST/302/303 method/headers, strips cross-origin credentials, and respects use_cookies=false across redirects', async () => {
    const workDir = await makeTempDir('mvp1-http-');
    const seenA: Array<{ url: string; method: string; headers: IncomingHttpHeaders; body: string }> = [];
    const seenB: Array<{ url: string; method: string; headers: IncomingHttpHeaders; body: string }> = [];

    const readReq = async (req: import('node:http').IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    };

    let originB = '';
    const srvB = await listenHttp(async (req, res) => {
      seenB.push({ url: req.url ?? '/', method: req.method ?? 'GET', headers: req.headers, body: await readReq(req) });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(String(req.headers.cookie ?? 'no-cookie'));
    });
    originB = srvB.origin;

    const srvA = await listenHttp(async (req, res) => {
      const body = await readReq(req);
      seenA.push({ url: req.url ?? '/', method: req.method ?? 'GET', headers: req.headers, body });
      if (req.url === '/post-302') {
        res.writeHead(302, { location: '/landing' });
        res.end();
      } else if (req.url === '/head-303') {
        res.writeHead(303, { location: '/landing' });
        res.end();
      } else if (req.url === '/post-303') {
        res.writeHead(303, { location: '/landing' });
        res.end();
      } else if (req.url === '/cross-origin') {
        res.writeHead(302, { location: `${originB}/dest` });
        res.end();
      } else if (req.url === '/same-origin-auth') {
        res.writeHead(302, { location: '/landing' });
        res.end();
      } else if (req.url === '/seed') {
        res.writeHead(200, { 'set-cookie': ['shared=seed; Path=/', 'sub=ok; Path=/c'] });
        res.end('seeded');
      } else if (req.url === '/nocookie-redir') {
        res.writeHead(302, { location: '/nocookie-final', 'set-cookie': 'hop1=nope; Path=/' });
        res.end();
      } else if (req.url === '/nocookie-final') {
        res.writeHead(200, { 'set-cookie': 'hop2=nope; Path=/' });
        res.end(String(req.headers.cookie ?? 'none'));
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`${req.method}:${body}`);
      }
    });

    const jar = new CookieJar();
    jar.store(new URL(originB), ['bjar=keep; Path=/']);
    const tools = createHttpTools({
      target: srvA.origin,
      authorizedTargets: [{ url: srvA.origin }, { url: originB }],
      jar,
      workDir
    });
    const op = (callID: string) => ({
      run: 'r1', sessionID: 's1', callID,
      signal: new AbortController().signal, deadline: Date.now() + 10_000
    });

    // POST -> 302 -> GET drops Content-Type and body while keeping other headers.
    await tools.request({
      url: `${srvA.origin}/post-302`, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace': 'yes' },
      body: '{"secret":1}', follow_redirects: true
    }, op('o1'));
    expect(seenA.at(-1)).toMatchObject({ url: '/landing', method: 'GET', body: '' });
    expect(seenA.at(-1)!.headers['content-type']).toBeUndefined();
    expect(seenA.at(-1)!.headers['x-trace']).toBe('yes');

    // HEAD -> 303 keeps HEAD.
    await tools.request({ url: `${srvA.origin}/head-303`, method: 'HEAD', follow_redirects: true }, op('o2'));
    expect(seenA.at(-1)).toMatchObject({ url: '/landing', method: 'HEAD' });

    // POST -> 303 -> GET strips Content-Type and body.
    await tools.request({
      url: `${srvA.origin}/post-303`, method: 'POST',
      headers: { 'content-type': 'text/plain' }, body: 'payload', follow_redirects: true
    }, op('o3'));
    expect(seenA.at(-1)).toMatchObject({ url: '/landing', method: 'GET', body: '' });
    expect(seenA.at(-1)!.headers['content-type']).toBeUndefined();

    // Same-origin redirect keeps explicit Authorization.
    await tools.request({
      url: `${srvA.origin}/same-origin-auth`, headers: { Authorization: 'Bearer same-tok' }, follow_redirects: true
    }, op('o4'));
    expect(seenA.at(-1)!.headers.authorization).toBe('Bearer same-tok');

    // Authorized cross-origin redirect strips explicit Cookie, Authorization, Proxy-Authorization, but keeps originB's own jar cookie.
    const cross = await tools.request({
      url: `${srvA.origin}/cross-origin`,
      headers: { Cookie: 'manual=1', Authorization: 'Bearer origA', 'X-Safe': 'keep' },
      follow_redirects: true
    }, op('o5'));
    expect(cross.preview).toBe('bjar=keep');
    expect(seenB.at(-1)!.headers.authorization).toBeUndefined();
    expect(seenB.at(-1)!.headers['x-safe']).toBe('keep');

    // use_cookies: false neither reads nor writes shared jar across full redirect chain, while preserving explicit Cookie.
    await tools.request({ url: `${srvA.origin}/seed` }, op('o6'));
    const noCookieRes = await tools.request({
      url: `${srvA.origin}/nocookie-redir`,
      use_cookies: false,
      follow_redirects: true,
      headers: { Cookie: 'explicit=only' }
    }, op('o7'));
    expect(noCookieRes.preview).toBe('explicit=only');
    expect(seenA.at(-2)!.headers.cookie).toBe('explicit=only');
    expect(seenA.at(-1)!.headers.cookie).toBe('explicit=only');
    expect(jar.header(new URL(`${srvA.origin}/c/test`))).toBe('sub=ok; shared=seed');

    await expect(tools.request({ url: `${srvA.origin}/landing`, use_cookies: 'false' }, op('o8')))
      .rejects.toBeInstanceOf(HttpRefused);

    // http.batch forwards per-item use_cookies and plugin schema accepts use_cookies on both http.request and http.batch.
    const hooks = createCtfAgentHooks({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'x'.repeat(40), tools: ['http.request', 'http.batch'] });
    const reqSchema = tool.schema.object(hooks.tool!.ctf_http_request!.args);
    const batchSchema = tool.schema.object(hooks.tool!.ctf_http_batch!.args);
    expect(reqSchema.safeParse({ url: `${srvA.origin}/1`, use_cookies: false }).success).toBe(true);
    expect(reqSchema.safeParse({ url: `${srvA.origin}/1`, use_cookies: 'false' }).success).toBe(false);
    expect(batchSchema.safeParse({ requests: [{ url: `${srvA.origin}/1`, use_cookies: false }, { url: `${srvA.origin}/2` }] }).success).toBe(true);

    const fBatch = await makeControlFixture({ target: srvA.origin, allowHttpBatch: true });
    await fBatch.dispatch('solver-b', 'domain-solver', 'X');
    await fBatch.callTool('solver-b', 'http.request', { url: `${srvA.origin}/seed` }, 'seed-b');
    const batchCookies = await fBatch.callTool('solver-b', 'http.batch', {
      requests: [
        { url: `${srvA.origin}/nocookie-final`, use_cookies: false },
        { url: `${srvA.origin}/nocookie-redir`, follow_redirects: true }
      ]
    }, 'batch-cookies');
    expect(batchCookies.results[0]).toMatchObject({ ok: true, preview: 'none' });
    expect(batchCookies.results[1]).toMatchObject({ ok: true, preview: 'shared=seed; hop1=nope' });
  });
});

describe('MVP-1 §2.2.3: control-rpc 8 MiB request cap & JSON 413', () => {
  it('permits 1 MiB base64 and 1 MiB utf8 control-char workspace.write, enforces 1 MiB decoded cap, and returns JSON 413 over 8 MiB', async () => {
    expect(MAX_BODY_BYTES).toBe(8 * 1024 * 1024);
    const { root, service, dispatch } = await makeControlFixture();
    await dispatch('solver-1', 'domain-solver', 'X');

    const rpc = await startControlRpc((sid, op, input, signal) => service.handle(sid, op, input, signal));
    cleanups.push(rpc.close);
    const hooks = createCtfAgentHooks({ controlUrl: rpc.url, controlToken: rpc.token, tools: ['workspace.write'] });
    const ctx = { sessionID: 'solver-1', messageID: 'm-w1', abort: new AbortController().signal } as never;

    const execWrite = async (callID: string, args: Record<string, unknown>) => {
      const box = { args: structuredClone(args) };
      await hooks['tool.execute.before']!({ sessionID: 'solver-1', tool: 'ctf_workspace_write', callID } as never, box as never);
      return hooks.tool!.ctf_workspace_write!.execute(box.args as never, ctx) as Promise<{ title: string; output: string }>;
    };

    // 1 MiB base64 (~1.33 MiB RPC payload)
    const rawBin = Buffer.alloc(1024 * 1024, 0xab);
    await execWrite('w-b64', { path: 'work/bin.dat', content: rawBin.toString('base64'), encoding: 'base64' });
    expect((await stat(join(root, 'workspace', 'X', 'work', 'solver-1', 'bin.dat'))).size).toBe(1024 * 1024);

    // 1 MiB utf8 \x01 (~6 MiB JSON-escaped RPC payload)
    await execWrite('w-ctrl', { path: 'work/ctrl.bin', content: '\x01'.repeat(1024 * 1024), encoding: 'utf8' });
    expect((await stat(join(root, 'workspace', 'X', 'work', 'solver-1', 'ctrl.bin'))).size).toBe(1024 * 1024);

    // 1 MiB + 1 decoded byte is still refused by workspace.write's own 1 MiB cap.
    const overDecoded = Buffer.alloc(1024 * 1024 + 1, 0x01).toString('base64');
    await expect(execWrite('w-over-decoded', { path: 'work/over.dat', content: overDecoded, encoding: 'base64' }))
      .rejects.toThrow('denied: content size');

    // Raw HTTP > 8 MiB returns 413 JSON, and plugin surfaces 'denied: request too large'.
    const bigRaw = await fetch(rpc.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${rpc.token}`, 'content-type': 'application/json' },
      body: 'x'.repeat(MAX_BODY_BYTES + 16)
    });
    expect(bigRaw.status).toBe(413);
    expect(bigRaw.headers.get('content-type')).toContain('application/json');
    expect(await bigRaw.json()).toEqual({ error: 'denied: request too large' });

    const hugeArgs = { path: 'work/huge.txt', content: '\x01'.repeat(1_500_000), encoding: 'utf8' };
    await expect(hooks['tool.execute.before']!({ sessionID: 'solver-1', tool: 'ctf_workspace_write', callID: 'w-8m' } as never, { args: hugeArgs } as never))
      .rejects.toThrow('denied: request too large');
  });
});

describe('MVP-1 §2.2.6: preview() prefix-only UTF-8 displayability', () => {
  it('handles >2 KiB multi-byte boundaries, invalid trailing bytes beyond 2 KiB, real EOF incomplete UTF-8, NUL and empty buffers', async () => {
    const splitBoundary = Buffer.concat([Buffer.alloc(2047, 0x61), Buffer.from('中'), Buffer.alloc(100, 0x62)]);
    expect(previewTextOrHex(splitBoundary)).toBe('a'.repeat(2047));

    const badTail = Buffer.concat([Buffer.alloc(3000, 0x61), Buffer.from([0xff])]);
    expect(previewTextOrHex(badTail)).toBe('a'.repeat(2048));

    const realEofIncomplete = Buffer.concat([Buffer.from('abcdefg'), Buffer.from([0xe4, 0xb8])]);
    expect(previewTextOrHex(realEofIncomplete)).toBe(realEofIncomplete.subarray(0, 8).toString('hex'));

    const nulInPrefix = Buffer.from('abc\0defghijk');
    expect(previewTextOrHex(nulInPrefix)).toBe(nulInPrefix.subarray(0, 8).toString('hex'));

    expect(previewTextOrHex(Buffer.alloc(0))).toBe('empty');
    expect(previewTextOrHex(Buffer.alloc(0), { empty: '' })).toBe('');

    // End-to-end HTTP preview (empty -> '')
    const srv = await listenHttp((req, res) => {
      if (req.url === '/empty') { res.writeHead(200); res.end(); return; }
      res.writeHead(200);
      res.end(splitBoundary);
    });
    const workDir = await makeTempDir('mvp1-prev-');
    const httpTools = createHttpTools({ target: srv.origin, jar: new CookieJar(), workDir });
    const op = { run: 'r', sessionID: 's', callID: 'p1', signal: new AbortController().signal, deadline: Date.now() + 5000 };
    expect((await httpTools.request({ url: `${srv.origin}/split` }, op)).preview).toBe('a'.repeat(2047));
    expect((await httpTools.request({ url: `${srv.origin}/empty` }, { ...op, callID: 'p2' })).preview).toBe('');

    // End-to-end CallbackManager HTTP preview (empty -> 'empty')
    const cbRoot = await makeTempDir('mvp1-cb-prev-');
    const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1' });
    const manager = new CallbackManager({
      config: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', returnPath: 'verified' },
      backend
    });
    cleanups.push(() => manager.closeAll());
    const bind = { run: 'r1', sessionID: 's', role: 'domain-solver', challengeId: 'X', execution: 'e1', callbacksDir: cbRoot, live: () => {} };
    const ch = await manager.create(bind, { protocol: 'http' }) as { channel: string; url: string };
    await fetch(ch.url, { method: 'POST', body: new Uint8Array(splitBoundary) });
    await fetch(ch.url, { method: 'POST', body: '' });
    const polled = await manager.poll(bind, { channel: ch.channel, limit: 10 }, new AbortController().signal) as { events: Array<{ preview: string }> };
    expect(polled.events.map(e => e.preview)).toEqual(['a'.repeat(2047), 'empty']);
  });
});

describe('MVP-1 §2.2.4: skill_references 3-stage delivery & post-redirect hint reset', () => {
  const skills = {
    'skill-alpha': {
      'guide-one': '# Guide One\nfirst body\n',
      'guide-two': '---\ndescription: Use when second method applies\n---\n# Guide Two\nsecond body\n'
    }
  };

  it('tracks pending -> committed across failed model.call, direct retry, aborted prepare, parallel prepares & compacting', async () => {
    const { service, dispatch, callTool } = await makeControlFixture({ withSkills: skills });
    await dispatch('solver-1', 'domain-solver', 'X', { description: 'Read guide-one' });

    // Initial full context prepares skill_references into pending (not committed yet).
    const prep1 = await service.handle('solver-1', 'context.prepare', { placement: 'chat.message', messageID: 'm1' }) as any;
    expect(JSON.parse(prep1.text.slice('[CTF investigation context]\n'.length)).skill_references.files.map((f: any) => f.file))
      .toEqual(['guide-one.md']);
    expect((service as any).skillReferencesDelivered.get('solver-1')).toBeUndefined();

    // Failed model.call clears pending so next context.prepare re-delivers.
    await expect(service.handle('solver-1', 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm1',
      contextDeliveries: [{ version: prep1.version, placement: 'chat.message', messageID: 'm1' }]
    })).rejects.toThrow('denied: agent mismatch');

    const prep2 = await service.handle('solver-1', 'context.prepare', { placement: 'chat.message', messageID: 'm2' }) as any;
    expect(JSON.parse(prep2.text.slice('[CTF investigation context]\n'.length)).skill_references.files.map((f: any) => f.file))
      .toEqual(['guide-one.md']);

    // Direct plugin retry on failed model.call (without fresh context.prepare) still commits on valid admission.
    await expect(service.handle('solver-1', 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2',
      contextDeliveries: [{ version: prep2.version, placement: 'chat.message', messageID: 'm2' }]
    })).rejects.toThrow('denied: agent mismatch');
    await service.handle('solver-1', 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm2',
      contextDeliveries: [{ version: prep2.version, placement: 'chat.message', messageID: 'm2' }]
    });
    expect([...(service as any).skillReferencesDelivered.get('solver-1').get('skill-alpha').files]).toEqual(['guide-one.md']);

    // Subsequent prepare (budget count delta, then same version) does not resend committed file.
    const delta1 = await service.handle('solver-1', 'context.prepare', {
      placement: 'tool.execute.after', callID: 'c1', visibleVersion: prep2.version
    }) as any;
    expect(JSON.parse(delta1.text.slice('[CTF investigation context]\n'.length)).skill_references).toBeUndefined();
    await expect(service.handle('solver-1', 'context.prepare', {
      placement: 'tool.execute.after', callID: 'c2', visibleVersion: delta1.version
    })).resolves.toEqual({ version: delta1.version, unchanged: true });

    await callTool('root', 'task.stop', { task_id: 'solver-1' });
    await dispatch('solver-2', 'domain-solver', 'X', { description: 'Use guide-one and guide-two' });

    // Pre-aborted signal rejects without mutating pending or committed.
    const aborted = new AbortController();
    aborted.abort();
    await expect(service.handle('solver-2', 'context.prepare', { placement: 'chat.message', messageID: 'm3' }, aborted.signal))
      .rejects.toThrow('denied: rpc abandoned');
    expect((service as any).skillReferencesPending.get('solver-2')).toBeUndefined();
    expect((service as any).skillReferencesDelivered.get('solver-2')).toBeUndefined();

    // Parallel tool.execute.after projections before model.call suppress duplicate assembly.
    const full2 = await service.handle('solver-2', 'context.prepare', { placement: 'chat.message', messageID: 'm3' }) as any;
    expect(JSON.parse(full2.text.slice('[CTF investigation context]\n'.length)).skill_references.files.map((f: any) => f.file))
      .toEqual(['guide-one.md', 'guide-two.md']);
    await expect(Promise.all([
      service.handle('solver-2', 'context.prepare', { placement: 'tool.execute.after', callID: 'p1', visibleVersion: full2.version }),
      service.handle('solver-2', 'context.prepare', { placement: 'tool.execute.after', callID: 'p2', visibleVersion: full2.version })
    ])).resolves.toEqual([
      { version: full2.version, unchanged: true },
      { version: full2.version, unchanged: true }
    ]);

    await service.handle('solver-2', 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm3',
      contextDeliveries: [{ version: full2.version, placement: 'chat.message', messageID: 'm3' }]
    });

    // compacting clears both committed and pending and never marks delivery: 'compaction_context' as having delivered refs.
    const compact = await service.handle('solver-2', 'context.prepare', { placement: 'compacting' }) as any;
    expect(JSON.parse(compact.text.slice('[CTF investigation context]\n'.length)).skill_references).toBeUndefined();
    expect((service as any).skillReferencesDelivered.get('solver-2')).toBeUndefined();
    expect((service as any).skillReferencesPending.get('solver-2')).toBeUndefined();

    const afterCompact = await service.handle('solver-2', 'context.prepare', { placement: 'chat.message', messageID: 'm4' }) as any;
    expect(JSON.parse(afterCompact.text.slice('[CTF investigation context]\n'.length)).skill_references.files.map((f: any) => f.file))
      .toEqual(['guide-one.md', 'guide-two.md']);
  });

  it('resets undelivered_skill_refs after Coordinator redirect so Solver B receives full diff again', async () => {
    const { service, dispatch, callTool } = await makeControlFixture({ withSkills: skills });
    await dispatch('solver-a', 'domain-solver', 'X', { description: 'Inspect guide-one' });

    const prepA = await service.handle('solver-a', 'context.prepare', { placement: 'chat.message', messageID: 'ma' }) as any;
    await service.handle('solver-a', 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'ma',
      contextDeliveries: [{ version: prepA.version, placement: 'chat.message', messageID: 'ma' }]
    });
    // First workbook entry arrives after initial guide-one delivery (r24 trigger b: remaining guide-two surfaced).
    await callTool('solver-a', 'recon.note', { slot: 'facts', text: 'initial synthetic fact' });
    await callTool('root', 'task.stop', { task_id: 'solver-a' });

    const partialBefore = await callTool('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(partialBefore.undelivered_skill_refs).toEqual(['guide-two — Use when second method applies']);

    // Deliver guide-two in a second solver turn before Critic/redirect so all installed files were presented.
    await callTool('root', 'challenge.unassign', { role: 'domain-solver' });
    await dispatch('solver-a-2', 'domain-solver', 'X', { description: 'Inspect guide-two' });
    const prepA2 = await service.handle('solver-a-2', 'context.prepare', { placement: 'chat.message', messageID: 'ma2' }) as any;
    await service.handle('solver-a-2', 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'ma2',
      contextDeliveries: [{ version: prepA2.version, placement: 'chat.message', messageID: 'ma2' }]
    });
    await callTool('root', 'task.stop', { task_id: 'solver-a-2' });

    const allDeliveredBefore = await callTool('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(allDeliveredBefore.undelivered_skill_refs).toBeUndefined();

    await callTool('root', 'progress.note', { stage: 'strategy', route: 'redirect', summary: 'pivot hypothesis', challenge: 'X' });
    await callTool('root', 'challenge.unassign', { role: 'domain-solver' });
    const afterRedirect = await callTool('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(afterRedirect.undelivered_skill_refs).toEqual(['guide-one', 'guide-two — Use when second method applies']);
  });
});

describe('MVP-1 §2.2.5 & §2.2.7: redirect card count & disabled engineer / disabled-recon engineer denial', () => {
  it('checks exact Coordinator questions card count against required_checks.length excluding supersedes', async () => {
    const { dispatch, callTool } = await makeControlFixture({ disabledRoles: PRODUCT_DISABLED_ROLES });
    await dispatch('critic-1', 'recovery-critic');
    await callTool('critic-1', 'progress.note', {
      stage: 'recovery', route: 'redirect', challenge: 'X',
      summary: 'needs two checks', required_checks: ['verify route A', 'verify route B']
    });

    const w0 = await callTool('root', 'progress.note', {
      stage: 'strategy', route: 'redirect', challenge: 'X',
      summary: 'adopt checks', required_checks: ['verify route A', 'verify route B']
    });
    expect(w0.warnings).toEqual([expect.stringContaining('0/2 new Coordinator questions since latest Critic note (count check only)')]);
    expect(w0.warnings[0]).toContain('ctf_recon_note({ challenge, slot: "questions", text })');

    const q1 = await callTool('root', 'recon.note', { challenge: 'X', slot: 'questions', text: 'verify route A' });
    const w1 = await callTool('root', 'progress.note', {
      stage: 'strategy', route: 'redirect', challenge: 'X',
      summary: 'adopt checks', required_checks: ['verify route A', 'verify route B']
    });
    expect(w1.warnings).toEqual([expect.stringContaining('1/2 new Coordinator questions')]);

    // Closing/updating an existing card via supersedes does not count as creating a new check card.
    await callTool('root', 'recon.note', { challenge: 'X', slot: 'questions', status: 'answered', supersedes: q1.id, text: 'verify route A updated' });
    const wStill1 = await callTool('root', 'progress.note', {
      stage: 'strategy', route: 'redirect', challenge: 'X',
      summary: 'adopt checks', required_checks: ['verify route A', 'verify route B']
    });
    expect(wStill1.warnings).toEqual([expect.stringContaining('1/2 new Coordinator questions')]);

    await callTool('root', 'recon.note', { challenge: 'X', slot: 'questions', text: 'verify route B' });
    const wOk = await callTool('root', 'progress.note', {
      stage: 'strategy', route: 'redirect', challenge: 'X',
      summary: 'adopt checks', required_checks: ['verify route A', 'verify route B']
    });
    expect(wOk.warnings).toBeUndefined();

    // V4 §2.1: the product configuration disables engineer at the control-layer entry.
    await expect(callTool('root', 'challenge.assign', { role: 'engineer', challenge: 'X' }))
      .rejects.toThrow('denied: dispatch: role disabled. active subagents: domain-solver, verifier, recovery-critic');

    // With engineer explicitly enabled and recon disabled, the engineer denial still omits recon.
    const legacy = await makeControlFixture({ disabledRoles: PRODUCT_DISABLED_ROLES.filter(role => role !== 'engineer') });
    await expect(legacy.callTool('root', 'challenge.assign', { role: 'engineer', challenge: 'X' }))
      .rejects.toThrow('engineer requires an active proposed candidate in the challenge workbook; use domain-solver for investigation');
  });
});

describe('MVP-1 §2.2.7: eval-baseline profile & --experience-db isolation', () => {
  it('validates eval-baseline example profile and parses --experience-db CLI options', async () => {
    const profilePath = join(REPO_ROOT, 'config', 'release-profile.eval-baseline.example.json');
    const profile = await loadReleaseProfile(profilePath);
    expect(profile.profileId).toBe('eval-baseline-local-docker');
    expect(profile.learning?.enabled).toBe(false);
    expect(profile.budget).toMatchObject({
      allowHttpBatch: true,
      allowCallbackRespond: true,
      allowCallbackHttpStatic: true,
      callbackMaxActivePerSession: 6,
      solverStagnationThreshold: 4,
      solverClosureReserveMs: 180_000,
      solverClosureNoCandidateReserveMs: 60_000,
      solverClosureAfterModelCalls: 24
    });
    expect(profile.deployment).toMatchObject({
      mode: 'local-docker',
      callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' }
    });

    expect(parseLaunchArgs([]).experienceDb).toBeUndefined();
    expect(parseLaunchArgs(['--experience-db', 'isolated']).experienceDb).toBe('isolated');
    expect(parseLaunchArgs(['--experience-db', '/tmp/custom-exp.sqlite']).experienceDb).toBe('/tmp/custom-exp.sqlite');
    expect(() => parseLaunchArgs(['--experience-db'])).toThrow(/invalid argument/);
  });

  it('wires isolated, shared, and custom --experience-db paths in launch() and blocks paths inside the repo', async () => {
    const dir = await makeTempDir('mvp1-exp-db-');
    const target = await listenHttp((_req, res) => { res.writeHead(200); res.end('ok'); });
    process.env.SYNTH_PROVIDER_KEY = 'provider-secret-12345678901234567890';
    await writeFile(join(dir, 'opencode.json'), JSON.stringify({
      model: 'fake/model',
      provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:SYNTH_PROVIDER_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } }
    }));
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'web', target: { protocol: 'http', url: target.origin } }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({
      profileId: 'mvp1-exp',
      opencode: { configPath: 'opencode.json' },
      challenges: 'challenges.json',
      reference: { enabled: false },
      budget: { wallClockMs: 10_000, maxSteps: 10, maxToolJobs: 2, maxObservableTokens: 10_000 },
      learning: { enabled: false, maxObservableTokens: 1000, wallClockMs: 5000 },
      os: { platform: 'macos' }
    }));

    fakeBridge.start.mockImplementation(async () => ({
      version: 'fake-1',
      close: async () => {},
      client: {
        app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) },
        session: {
          create: async () => ({ data: { id: 'root' } }),
          promptAsync: async () => ({}),
          get: async () => ({ data: { id: 'root', agent: 'coordinator' } }),
          children: async () => ({ data: [] }),
          messages: async () => ({
            data: [
              { info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [] },
              { info: { id: 'a1', sessionID: 'root', parentID: 'u1', role: 'assistant', agent: 'coordinator', tokens: { input: 5, output: 2, reasoning: 0 }, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'done' }] }
            ]
          }),
          status: async () => ({ data: { root: { type: 'idle' } } }),
          abort: async () => ({ data: true })
        }
      }
    }));

    const runsRoot = join(dir, 'runs');
    const customDb = join(dir, 'custom-dir', 'exp.sqlite');

    // 1. isolated
    const resIso = await launch({
      allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot, runId: 'r-iso', deadlineMs: 5000, experienceDb: 'isolated'
    });
    expect(resIso.status).toBe('completed');
    expect((await stat(join(runsRoot, 'r-iso', 'state', 'experience.sqlite'))).isFile()).toBe(true);
    await expect(stat(join(runsRoot, 'experience.sqlite'))).rejects.toThrow();
    expect(JSON.parse(await readFile(join(runsRoot, 'r-iso', 'state', 'run.json'), 'utf8')).experienceDbMode).toBe('isolated');

    // 2. custom external path
    const resCustom = await launch({
      allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot, runId: 'r-custom', deadlineMs: 5000, experienceDb: customDb
    });
    expect(resCustom.status).toBe('completed');
    expect((await stat(customDb)).isFile()).toBe(true);
    await expect(stat(join(runsRoot, 'r-custom', 'state', 'experience.sqlite'))).rejects.toThrow();
    expect(JSON.parse(await readFile(join(runsRoot, 'r-custom', 'state', 'run.json'), 'utf8')).experienceDbMode).toBe('custom');

    // 3. omitted -> shared under runsRoot
    const resShared = await launch({
      allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot, runId: 'r-shared', deadlineMs: 5000
    });
    expect(resShared.status).toBe('completed');
    expect((await stat(join(runsRoot, 'experience.sqlite'))).isFile()).toBe(true);
    await expect(stat(join(runsRoot, 'r-shared', 'state', 'experience.sqlite'))).rejects.toThrow();
    expect(JSON.parse(await readFile(join(runsRoot, 'r-shared', 'state', 'run.json'), 'utf8')).experienceDbMode).toBe('shared');

    // 4. inside repository rejected before OpenCode starts
    const beforeCalls = fakeBridge.start.mock.calls.length;
    await expect(launch({
      allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot, runId: 'r-bad', deadlineMs: 5000,
      experienceDb: join(REPO_ROOT, 'runs-evil.sqlite')
    })).rejects.toThrow('experience database path must be outside the repository and product/');
    expect(fakeBridge.start).toHaveBeenCalledTimes(beforeCalls);
    expect(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).toContain('ctf-agent');
  });
});
