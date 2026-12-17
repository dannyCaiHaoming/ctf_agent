import { afterEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { prepareRun } from '../../apps/launcher/src/run-prep.js';
import { readMaterial } from '../../apps/launcher/src/intake-tools.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });
async function fixture() {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'g-team-')));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'evidence'));
  await writeFile(join(dir, 'binary.bin'), Buffer.from([0, 255, 1, 2, 3, 4, 5, 6, 7]));
  await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'X', statement: 'a'.repeat(32767) + '界'.repeat(20), materials: ['binary.bin'] }] }));
  const challenges = await prepareRun({ challengesPath: join(dir, 'challenges.json'), workspace: join(dir, 'workspace'), evidence: join(dir, 'evidence'), secrets: [] });
  const sessions: Record<string, { parentID: string; agent: string }> = {};
  const client = { session: { get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, ...sessions[sessionID] } }),
    messages: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root' ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: c.audit.filter(r => r.op === 'dispatch.register').map(r => { const callID = (r.detail as { callID: string }).callID; return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice(9) } } }; }) }] : [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const c = new ControlService({ client: client as never, budget: { maxModelCalls: 100, maxObservableTokens: 10000, allowParallelStaticAnalysis: true }, expiresAt: Date.now() + 60000,
    workdir: join(dir, 'opencode'), skillRoot: join(dir, 'skills'), challenges });
  c.bindRoot('root'); cleanup.push(() => c.stopAll('cleanup'));
  async function bind(id: string, role: string) {
    sessions[id] = { parentID: 'root', agent: role };
    let version:string|undefined;
    if(role==='verifier'){
      const engineer=[...c.bindings.values()].find(b=>b.role==='engineer')!.sessionID;
      await c.handle(engineer,'tool.execute',{tool:'workspace.write',callID:'d-input-write',args:{path:'work/d-input',content:'x'}});
      const a=await c.handle(engineer,'tool.execute',{tool:'artifact.publish',callID:'d-input-publish',args:{source:'file',path:'work/d-input'}}) as {ref:string};
      const p=await c.handle(engineer,'tool.execute',{tool:'package.publish',callID:'d-package-publish',args:{candidate:{ref:a.ref,start:0,end:1},files:[],extraction:'all',premises:[]}}) as {version:string};
      version=p.version;
    }
    if (['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst'].includes(role)) await c.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { challenge: 'X', role,...(version?{version}:{}) } });
    await c.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${id}`, args: { subagent_type: role,background:role==='engineer'||role==='verifier' } });
    if(role==='engineer'||role==='verifier')await c.handle('root','tool.after',{tool:'task',callID:`dispatch-${id}`,metadata:{sessionId:id},output:'running'});
    await c.handle(id, 'chat.message', { agent: role });
  }
  let n = 0;
  async function execute(id: string, tool: string, args: Record<string, unknown> = {}) {
    const callID = `call-${++n}`;
    await c.handle(id, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID, args });
    return c.handle(id, 'tool.execute', { tool, callID, args });
  }
  return { c, dir, challenges, bind, execute };
}

// Missing first-bind preparation or a common work root breaks real E materials and session isolation.
it('E prepareRun binds the real materials and prepares separate work before first admission', async () => {
  const { c, dir, challenges, bind, execute } = await fixture();
  await bind('intake', 'intake');
  expect(await execute('intake', 'challenge.list')).toMatchObject({ challenges: [{ id: 'X' }] });
  await bind('solver', 'domain-solver'); await bind('engineer', 'engineer');
  expect(challenges[0]!.materialsDir).toBe(join(dir, 'workspace/X/materials'));
  for (const id of ['solver', 'engineer']) {
    expect(c.bindings.get(id)).toMatchObject({ challengeId: 'X' });
    expect((await stat(join(dir, 'workspace/X/work', id))).isDirectory()).toBe(true);
    await expect(c.handle(id, 'model.call', { agent: id === 'solver' ? 'domain-solver' : 'engineer' })).resolves.toHaveProperty('admitNo');
  }
  await execute('solver', 'workspace.write', { path: 'work/private.txt', content: 'solver only' });
  await execute('engineer', 'workspace.write', { path: 'work/private.txt', content: 'engineer only' });
  expect(await readFile(join(dir, 'workspace/X/work/solver/private.txt'), 'utf8')).toBe('solver only');
  expect(await execute('engineer', 'workspace.read', { path: 'work/private.txt' })).toMatchObject({ text: 'engineer only' });
  await expect(execute('engineer', 'workspace.read', { path: 'work/../solver/private.txt' })).rejects.toThrow('workspace path');
  await expect(execute('engineer', 'workspace.read', { path: join(dir, 'workspace/X/work/solver/private.txt') })).rejects.toThrow('workspace path');
  for (const path of ['materials/statement.md', 'published/fake.txt']) await expect(execute('engineer', 'workspace.write', { path, content: 'no' })).rejects.toThrow();
});

// Divergent page/cursor/binary handling would make Intake and Solver see different pinned evidence.
it('E and G read the same UTF-8 pages and binary signature and reject escaping links', async () => {
  const { dir, challenges, bind, execute } = await fixture(); await bind('solver', 'domain-solver');
  for (const path of ['statement.md', 'binary.bin']) {
    let cursor: string | undefined;
    do {
      const e = await readMaterial(challenges, { id: 'X', path, cursor });
      const g = await execute('solver', 'workspace.read', { path: `materials/${path}`, cursor }) as Record<string, unknown>;
      const { id: _id, path: _path, ...expected } = e;
      expect(g).toEqual({ path: `materials/${path}`, ...expected });
      cursor = 'nextCursor' in e ? e.nextCursor ?? undefined : undefined;
    } while (cursor);
  }
  await expect(readMaterial(challenges, { id: 'X', path: 'statement.md', cursor: '32768' })).rejects.toThrow('cursor');
  await expect(execute('solver', 'workspace.read', { path: 'materials/statement.md', cursor: '32768' })).rejects.toThrow('cursor');
  await symlink(join(dir, 'binary.bin'), join(challenges[0]!.materialsDir, 'escape'));
  await expect(readMaterial(challenges, { id: 'X', path: 'escape' })).rejects.toThrow('material path');
  await expect(execute('solver', 'workspace.read', { path: 'materials/escape' })).rejects.toThrow('workspace path');
});

// Progress notes are human-review aids, not a second judge: only the existing Critic and Coordinator may write them.
it('records bounded Critic judgement and Coordinator decision separately and denies other roles', async () => {
  const { c, bind, execute } = await fixture();
  await bind('critic', 'recovery-critic');
  const digest = await execute('critic', 'progress.read', { limit: 5 }) as { schema: string; eventCount: number; recent: unknown[] };
  expect(digest.schema).toBe('progress-digest/v1');
  expect(digest.eventCount).toBeGreaterThan(0);
  expect(digest.recent.length).toBeLessThanOrEqual(5);

  const capabilityGap = { kind: 'harness_contract', detail: 'Synthetic job has no network access' };
  const note = {
    stage: 'recovery', route: 'redirect', summary: 'job reached its network boundary',
    blocker: 'network unavailable to job', repeatedRoute: 'job.run/call-a', nextAction: 'review the local inputs',
    capabilityGap
  };
  const critic = await execute('critic', 'progress.note', note);
  expect(critic).toMatchObject({ source: 'recovery-critic', route: 'redirect', capabilityGap });
  const decision = await execute('root', 'progress.note', {
    stage: 'recovery', route: 'continue', summary: 'accepted redirect', nextAction: 'revise experiment'
  }) as { source: string; route: string };
  expect(decision).toMatchObject({ source: 'coordinator', route: 'continue' });
  const notes = c.audit.filter(record => record.op === 'progress.note');
  expect(notes.map(record => record.role)).toEqual(['recovery-critic', 'coordinator']);
  expect(notes[0]?.detail).toMatchObject({ capabilityGap });

  await bind('solver', 'domain-solver');
  await expect(execute('solver', 'progress.read', {})).rejects.toThrow('tool not permitted');
  await expect(execute('solver', 'progress.note', note)).rejects.toThrow('tool not permitted');
  await expect(execute('critic', 'progress.note', { stage: 'solve', route: 'loop', summary: 'bad route' })).rejects.toThrow('progress route');
  await expect(execute('critic', 'progress.note', { stage: 'solve', route: 'continue', summary: 'bad gap', capabilityGap: { kind: 'magic', detail: 'x' } })).rejects.toThrow('progress capability gap');
});

// C must deny direct execution as well as hook visibility; Verifier keeps local recomputation only.
it('enforces all ten roles at both hooks and execution, with independent Verifier work', async () => {
  const { bind, execute, c } = await fixture();
  // V14: the static-analyst has a challenge and a workspace, yet is refused exactly like the roles without one.
  for (const role of ['intake', 'reference', 'strategy', 'recovery-critic', 'static-analyst']) {
    await bind(role, role);
    for (const tool of ['workspace.write', 'job.run', 'http.request']) {
      await expect(execute(role, tool, { path: 'work/x', content: 'no', argv: [process.execPath, '-e', ''], url: 'http://127.0.0.1:1' })).rejects.toThrow('tool not permitted');
      await expect(c.handle(role, 'tool.execute', { tool, callID: `bypass-${role}-${tool}`, args: {} })).rejects.toThrow('tool not permitted');
    }
  }
  for (const role of ['recon', 'domain-solver', 'engineer', 'verifier']) {
    await bind(role, role);
    await execute(role, 'workspace.write', { path: 'work/own.txt', content: role });
    expect(await execute(role, 'workspace.read', { path: 'work/own.txt' })).toMatchObject({ text: role });
    const prepared=role==='verifier'?await execute(role,'package.prepare',{}) as {preparation:string}:undefined;
    const result = await execute(role, 'job.run', { ...(prepared?{preparation:prepared.preparation}:{}),argv: [process.execPath, '-e', 'console.log(6*7)'], timeout_ms: 3000 });
    expect(result).toMatchObject({ state: 'exited', exitCode: 0 });
    if (role === 'engineer' || role === 'verifier') {
      await expect(execute(role, 'http.request', { url: 'http://127.0.0.1:1' })).rejects.toThrow('tool not permitted');
      await expect(c.handle(role, 'tool.execute', { tool: 'http.request', callID: `direct-${role}`, args: {} })).rejects.toThrow('tool not permitted');
    }
  }
  await expect(execute('root', 'workspace.write', { path: 'work/x', content: 'no' })).rejects.toThrow('tool not permitted');
  await expect(execute('verifier', 'workspace.read', { path: 'work/../domain-solver/own.txt' })).rejects.toThrow('workspace path');
});

it('gates workspace.diff like workspace.read at hooks and execution and keeps each session private', async () => {
  const { bind, execute, c, dir } = await fixture();
  for (const role of ['intake', 'reference', 'strategy', 'recovery-critic']) await bind(role, role);
  for (const id of ['root', 'intake', 'reference', 'strategy', 'recovery-critic']) {
    await expect(execute(id, 'workspace.diff', { a: 'materials/statement.md', b: 'materials/statement.md' })).rejects.toThrow('tool not permitted');
    await expect(c.handle(id, 'tool.execute', { tool: 'workspace.diff', callID: `direct-${id}`, args: {} })).rejects.toThrow('tool not permitted');
  }
  for (const role of ['recon', 'domain-solver', 'engineer', 'verifier']) {
    await bind(role, role);
    await execute(role, 'workspace.write', { path: 'work/before', content: 'old\n' });
    await execute(role, 'workspace.write', { path: 'work/after', content: role + '\n' });
    expect(await execute(role, 'workspace.diff', { a: 'work/before', b: 'work/after' })).toMatchObject({
      differences: [{ type: 'changed', a: { line: 1, text: 'old\n' }, b: { line: 1, text: role + '\n' } }], truncated: false
    });
  }
  await symlink(join(dir, 'workspace/X/work/domain-solver/after'), join(dir, 'workspace/X/work/verifier/link'));
  for (const path of ['.', 'work/../domain-solver/after', join(dir, 'workspace/X/work/domain-solver/after'), 'work/link']) {
    for (const side of ['a', 'b']) await expect(execute('verifier', 'workspace.diff',
      { a: 'work/before', b: 'work/after', [side]: path })).rejects.toThrow('workspace path');
  }
});
