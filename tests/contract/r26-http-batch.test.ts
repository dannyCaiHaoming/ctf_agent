import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type RequestListener } from 'node:http';
import { ControlService } from '../../apps/launcher/src/control-service.js';

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const f of clean.splice(0).reverse()) await f(); });

async function server(handler: RequestListener) {
  const s = createServer(handler);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  clean.push(() => new Promise<void>(r => { s.close(() => r()); s.closeAllConnections(); }));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}

async function fixture(target: string) {
  const dir = await mkdtemp(join(tmpdir(), 'r26-batch-'));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const materialsDir = join(dir, 'X', 'materials');
  await mkdir(materialsDir, { recursive: true });
  const challenges = [{ id: 'X', title: null, reachability: null, materials: [], materialsDir, target: { protocol: 'http' as const, url: target, host: '127.0.0.1', port: Number(new URL(target).port) } }];
  const client = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { parentID: 'root', agent: sessionID.startsWith('eng') ? 'engineer' : 'domain-solver' } }),
      messages: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root'
        ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: c.audit.filter(r => r.op === 'dispatch.register').map(r => {
            const callID = (r.detail as { callID: string }).callID;
            return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice(9) } } };
          }) }]
        : [] }),
      children: async () => ({ data: [] }),
      abort: vi.fn(async (_input: { sessionID: string }): Promise<{ data: boolean }> => ({ data: true }))
    }
  };
  const c = new ControlService({ client: client as never, runId: 'run-batch', budget: { maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 20, allowHttpBatch: true },
    expiresAt: Date.now() + 60000, workdir: join(dir, 'opencode'), skillRoot: dir, challenges } as never);
  c.bindRoot('root');
  clean.push(() => c.stopAll('cleanup'));
  const bind = async (id: string, role: 'domain-solver' | 'engineer') => {
    await c.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role, challenge: 'X' } });
    await c.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${id}`, args: { subagent_type: role, background: false } });
    await c.handle(id, 'chat.message', { agent: role });
  };
  await bind('a', 'domain-solver');
  return { c, bind };
}

async function batch(c: ControlService, sessionID: string, requests: object[], callID = 'batch-1', timeoutMs = 5000) {
  const args = { requests, timeout_ms: timeoutMs };
  await c.handle(sessionID, 'tool.before', { tool: 'ctf_http_batch', callID, args });
  return c.handle(sessionID, 'tool.execute', { tool: 'http.batch', args, callID }) as Promise<{ durationMs: number; results: Array<{ ok: boolean; status?: number; error?: string }> }>;
}

it('creates all requests before awaiting any response so the target observes overlap', async () => {
  let started = 0;
  let release!: () => void;
  const bothArrived = new Promise<void>(resolve => { release = resolve; });
  const target = await server((_req, res) => {
    started += 1;
    if (started === 2) release();
    void bothArrived.then(() => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
  });
  const { c } = await fixture(target);
  const result = await batch(c, 'a', [{ url: `${target}/one` }, { url: `${target}/two` }]);
  expect(result.results.map(r => r.ok && r.status)).toEqual([200, 200]);
  expect(started).toBe(2);
  expect(c.httpLedgerSnapshot().challenges[0]).toMatchObject({ calls: { registered: 1, results: { completed: 1 } }, hops: { started: 2, responded: 2 } });
});

it('keeps other items running when one item is out of scope', async () => {
  const target = await server((_req, res) => { res.writeHead(200); res.end('ok'); });
  const other = await server((_req, res) => { res.writeHead(200); res.end('nope'); });
  const { c } = await fixture(target);
  const result = await batch(c, 'a', [{ url: `${target}/ok` }, { url: `${other}/outside` }]);
  expect(result.results[0]).toMatchObject({ ok: true, status: 200 });
  expect(result.results[1]).toMatchObject({ ok: false, error: 'scope' });
});

it('refuses a batch from a role without http permission and keeps the single-request path unchanged', async () => {
  const target = await server((_req, res) => { res.writeHead(200); res.end('ok'); });
  const { c, bind } = await fixture(target);
  await bind('eng1', 'engineer');
  await expect(batch(c, 'eng1', [{ url: `${target}/a` }, { url: `${target}/b` }])).rejects.toThrow('tool not permitted');
  const single = await c.handle('a', 'tool.execute', { tool: 'http.request', args: { url: `${target}/single` }, callID: 'single-1' });
  expect(single).toMatchObject({ status: 200 });
});

it('r27: refuses a case-duplicate or mixed-case forbidden header per item and keeps valid items with their header case', async () => {
  const seen: Array<{ url: string; raw: string[] }> = [];
  const target = await server((req, res) => { seen.push({ url: req.url ?? '/', raw: [...req.rawHeaders] }); res.writeHead(200); res.end('ok'); });
  const { c } = await fixture(target);
  const result = await batch(c, 'a', [
    { url: `${target}/dup`, headers: { Authorization: '1', authorization: '2' } },
    { url: `${target}/forbidden`, headers: { 'Transfer-Encoding': 'chunked' } },
    { url: `${target}/ok`, headers: { 'X-Custom-Mixed': 'v', Authorization: 'Bearer t' } }
  ]);
  expect(result.results[0]).toMatchObject({ ok: false, error: 'header' });
  expect(result.results[1]).toMatchObject({ ok: false, error: 'header' });
  expect(result.results[2]).toMatchObject({ ok: true, status: 200 });
  expect(seen.map(s => s.url)).toEqual(['/ok']);
  const names = seen[0]!.raw.filter((_v, i) => i % 2 === 0);
  expect(names).toEqual(expect.arrayContaining(['X-Custom-Mixed', 'Authorization']));
  expect(names).not.toContain('x-custom-mixed');
});
