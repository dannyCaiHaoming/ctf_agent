import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlService, MANAGED_TOOLS, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { managedToolId } from '../../apps/opencode-plugin/src/index.js';
import { acceptsArgs, createPluginHarness, requiredKeys, schemaKeys } from './helpers/v2-plugin-test-harness.js';

// V14-1C contract tests: one table of what the plugin offers, what only the host accepts, what belongs to one role and what needs a switch,
// checked against the plugin schemas and against direct host calls. Loopback and short local processes only; no model, no container.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** (a) The public argument keys of every managed tool: `required` then `optional`. */
const PUBLIC: Record<string, { required: readonly string[]; optional: readonly string[] }> = {
  'challenge.list': { required: [], optional: [] },
  'challenge.read': { required: ['id', 'path'], optional: ['cursor'] },
  'challenge.assign': { required: ['role', 'challenge'], optional: ['version'] },
  'challenge.unassign': { required: ['role'], optional: [] },
  'task.stop': { required: ['task_id'], optional: [] },
  'verification.read': { required: ['challenge', 'version', 'result'], optional: ['cursor'] },
  'completion.request': { required: ['challenge', 'version'], optional: ['result'] },
  'progress.read': { required: [], optional: ['limit'] },
  'progress.note': { required: ['stage', 'route', 'summary'], optional: ['blocker', 'repeatedRoute', 'nextAction', 'capabilityGap', 'challenge', 'reviewed_ids', 'required_checks', 'skip_review_reason'] },
  'recon.note': { required: [], optional: ['kind', 'related_ids', 'evidence_refs', 'observation', 'assessment', 'next_action', 'next_reason', 'slot', 'text', 'status', 'scope', 'test', 'supersedes', 'premises', 'challenge'] },
  'recon.read': { required: [], optional: ['kind', 'after_id', 'ids', 'step_id', 'cursor', 'start_sequence', 'end_sequence', 'limit'] },
  'experience.search': { required: ['query'], optional: ['tags', 'kind', 'limit'] },
  'experience.read': { required: ['kind', 'id'], optional: ['version', 'cursor'] },
  'workspace.list': { required: [], optional: ['path'] },
  'workspace.read': { required: ['path'], optional: ['cursor'] },
  'workspace.search': { required: [], optional: ['path', 'needle', 'needles'] },
  'workspace.view': { required: ['path'], optional: [] },
  'workspace.diff': { required: ['a', 'b'], optional: [] },
  'workspace.write': { required: ['path', 'content'], optional: ['encoding'] },
  'http.request': { required: ['url'], optional: ['method', 'body', 'body_base64', 'body_path', 'headers', 'follow_redirects', 'use_cookies', 'timeout_ms', 'body_pacing'] },
  'http.batch': { required: ['requests'], optional: ['timeout_ms'] },
  'callback.create': { required: [], optional: ['protocol', 'label', 'responses', 'tcp_framing', 'http_routes', 'http_response'] },
  'callback.poll': { required: ['channel'], optional: ['cursor', 'limit', 'wait_ms'] },
  'callback.close': { required: ['channel'], optional: [] },
  'job.run': { required: ['argv'], optional: ['preparation', 'timeout_ms', 'wait_ms'] },
  'job.read': { required: ['job', 'stream'], optional: ['cursor'] },
  'job.cancel': { required: ['job'], optional: [] },
  'artifact.publish': { required: ['source'], optional: ['path', 'job', 'stream', 'resource', 'start', 'end'] },
  'artifact.read': { required: ['ref'], optional: ['cursor', 'challenge', 'stream'] },
  'package.publish': { required: ['candidate', 'extraction'], optional: ['files', 'argv', 'premises'] },
  'package.read': { required: ['version', 'component'], optional: ['path', 'cursor'] },
  'package.prepare': { required: [], optional: [] },
  'verification.report': { required: ['judgment', 'mode', 'rationale', 'sourceFlow'], optional: ['premises', 'issues', 'requirements', 'evidence', 'comparison'] }
};
/** (b) Keys the host takes from its own callers and tests; the plugin must not offer them. */
const INTERNAL = [{ tool: 'job.run', key: 'completion', value: 'terminal' }] as const;
/** (c) Public keys that only one role may send; from any other role the host refuses the whole call. */
const ROLE_ONLY = [
  { tool: 'job.run', key: 'preparation', role: 'verifier', value: 'p', denial: 'denied: job arguments', others: ['recon', 'domain-solver', 'engineer'] },
  { tool: 'artifact.read', key: 'challenge', role: 'recovery-critic', value: 'X', denial: 'denied: artifact arguments', others: ['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst'] },
  { tool: 'artifact.read', key: 'stream', role: 'recovery-critic', value: 'stdout', denial: 'denied: artifact arguments', others: ['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst'] }
] as const;
/** (d) Public tools or keys that need a run switch, and the refusal without it. */
const SWITCHED = [
  { tool: 'http.batch', key: 'requests', budget: 'allowHttpBatch', denial: 'denied: http batch disabled' },
  { tool: 'http.request', key: 'body_pacing', budget: 'allowHttpBodyPacing', denial: 'denied: http body pacing disabled' },
  { tool: 'job.run', key: 'wait_ms', budget: 'allowAsyncJobs', denial: 'denied: async jobs disabled' },
  { tool: 'artifact.read', key: 'challenge', budget: 'allowCriticSettledOutputRead', denial: 'denied: artifact source' }
] as const;

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of cleanups.splice(0).reverse()) await f(); });
const messageOf = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message);

async function fixture(budget: Partial<RunBudget> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'v14-matrix-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const server = createServer((req, res) => { req.resume(); req.on('end', () => res.end('body')); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store = new ExperienceStore(join(root, 'experience.sqlite')), materialsDir = join(root, 'X', 'materials');
  cleanups.push(() => store.close());
  mkdirSync(materialsDir, { recursive: true });
  const agents = new Map<string, string>(), tasks: Array<{ callID: string; child: string }> = [];
  const client = { session: {
    get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
    messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' },
      parts: tasks.map(t => ({ type: 'tool', tool: 'task', callID: t.callID, state: { metadata: { sessionId: t.child } } })) }] }),
    children: async () => ({ data: [] }), abort: async () => ({ data: true }), promptAsync: async () => ({ data: undefined })
  } };
  const c = new ControlService({ client, runId: 'matrix', experienceStore: store, expiresAt: Date.now() + 3_600_000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), deployment: { mode: 'local-docker' },
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 20, allowParallelStaticAnalysis: true, ...budget },
    challenges: [{ id: 'X', title: null, target: { protocol: 'http', url, host: '127.0.0.1', port: Number(new URL(url).port) }, reachability: null, materials: [], materialsDir }] } as never);
  cleanups.push(() => c.stopAll('test'));
  c.bindRoot('root');
  let n = 0, version: string | undefined;
  const exec = (sid: string, tool: string, args: object) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
  /** The child session is named after its role; a Verifier is bound to a package made by the solver, which must come first. */
  const dispatch = async (role: string) => {
    const callID = `dispatch-${++n}`;
    agents.set(role, role); tasks.push({ callID, child: role });
    if (role !== 'recovery-critic') await exec('root', 'challenge.assign', { role, challenge: 'X', ...(role === 'verifier' ? { version } : {}) });
    await c.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: true } });
    await c.handle(role, 'chat.message', { agent: role, messageID: `u-${callID}` });
  };
  const packaged = async () => {
    await exec('domain-solver', 'workspace.write', { path: 'work/c.txt', content: 'candidate' });
    const { ref } = await exec('domain-solver', 'artifact.publish', { source: 'file', path: 'work/c.txt' });
    version = (await exec('domain-solver', 'package.publish', { candidate: { ref, start: 0, end: 9 }, files: [], extraction: 'all', premises: [] })).version;
    return ref as string;
  };
  return { c, url, exec, dispatch, packaged, jobs: () => (c as any).admittedJobs as number };
}
const OK = [process.execPath, '-e', ''];

describe('V14-1C tool contract matrix: the plugin schemas', () => {
  const plugin = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123', tools: [...MANAGED_TOOLS] });
  const description = (tool: string) => plugin.description(tool);

  it('every managed tool has exactly the public keys of the table, required and optional alike', () => {
    expect(Object.keys(PUBLIC).sort()).toEqual([...MANAGED_TOOLS].sort());
    expect(plugin.toolIds()).toEqual([...MANAGED_TOOLS].map(managedToolId).sort());
    for (const [tool, { required, optional }] of Object.entries(PUBLIC)) {
      const keys = schemaKeys(tool), needed = requiredKeys(tool);
      expect([needed, keys.filter(k => !needed.includes(k)).sort()], tool).toEqual([[...required].sort(), [...optional].sort()]);
    }
  });

  it('internal keys are not offered, while role and switch keys are, and their descriptions say so', () => {
    for (const { tool, key } of INTERNAL) expect(schemaKeys(tool), `${tool}.${key}`).not.toContain(key);
    for (const { tool, key } of [...ROLE_ONLY, ...SWITCHED]) expect(schemaKeys(tool), `${tool}.${key}`).toContain(key);
    expect(description('job.run')).toContain('Verifier passes preparation');
    expect(description('job.run')).toContain('opt-in');
    expect(description('artifact.read')).toMatch(/Recovery Critic: .*opt-in settled http\/job with challenge and job stream/);
  });

  it('both assignment tools know static-analyst; the assign text is fixed at 608 bytes', () => {
    for (const tool of ['challenge.assign', 'challenge.unassign'])
      expect(['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst', 'recovery-critic', 'coordinator'].map(role => acceptsArgs(tool, { role, ...(tool === 'challenge.assign' ? { challenge: 'X' } : {}) })), tool).toEqual([true, true, true, true, true, false, false]);
    const text = description('challenge.assign');
    expect(Buffer.byteLength(text, 'utf8')).toBe(608);
    expect(text).toContain('opt-in static-analyst is read-only and may run in parallel');
  });
});

describe('V14-1C tool contract matrix: what the host accepts', { timeout: 30_000 }, () => {
  it('the internal key works in a direct call and still takes one value only', async () => {
    const f = await fixture();
    await f.dispatch('domain-solver');
    for (const { tool, key, value } of INTERNAL) {
      expect(await f.exec('domain-solver', tool, { argv: OK, wait_ms: 0, [key]: value })).toMatchObject({ state: 'exited', exitCode: 0 });
      expect(await messageOf(f.exec('domain-solver', tool, { argv: OK, [key]: 'other' }))).toBe('denied: job completion');
    }
    expect(f.jobs()).toBe(1);
  });

  it('a role key from any other role refuses the call before it costs anything; without the key the call is judged normally', async () => {
    const f = await fixture();
    await f.dispatch('domain-solver');
    const ref = await f.packaged();
    // The host takes an Engineer only once the workbook has a candidate.
    await f.exec('domain-solver', 'recon.note', { slot: 'candidate', text: 'synthetic candidate' });
    for (const role of ['recon', 'engineer', 'verifier', 'static-analyst']) await f.dispatch(role);
    const before = { jobs: f.jobs(), resources: f.c.resourceSnapshot().length };
    for (const { tool, key, value, denial, others } of ROLE_ONLY) for (const role of others) {
      const args = tool === 'job.run' ? { argv: OK } : { ref };
      for (const v of [value, '', null, 0]) expect(await messageOf(f.exec(role, tool, { ...args, [key]: v })), `${role} ${tool}.${key}=${JSON.stringify(v)}`).toBe(denial);
      // job.run limits are judged at the check too; artifact.read arguments only at the call, which decides.
      if (tool === 'job.run') expect(await messageOf(f.c.handle(role, 'tool.before', { tool: 'ctf_job_run', callID: `c-${role}`, args: { ...args, [key]: value } })), `${role} check`).toBe(denial);
    }
    expect({ jobs: f.jobs(), resources: f.c.resourceSnapshot().length }).toEqual(before);
    for (const role of ['recon', 'domain-solver', 'engineer']) expect(await f.exec(role, 'job.run', { argv: OK }), role).toMatchObject({ state: 'exited', exitCode: 0 });
    for (const role of ['recon', 'domain-solver', 'engineer', 'verifier']) expect(await f.exec(role, 'artifact.read', { ref }), role).toMatchObject({ ref });
  });

  it('the owning roles get past that refusal: the Verifier runs its prepared package, the Critic reads settled output', async () => {
    const f = await fixture({ allowCriticSettledOutputRead: true });
    await f.dispatch('domain-solver');
    const ref = await f.packaged(), done = await f.exec('domain-solver', 'job.run', { argv: [process.execPath, '-e', 'process.stdout.write("out")'] });
    await f.dispatch('verifier');
    const { preparation } = await f.exec('verifier', 'package.prepare', {});
    expect(await f.exec('verifier', 'job.run', { argv: OK, preparation })).toMatchObject({ state: 'exited', exitCode: 0 });
    expect(await messageOf(f.exec('verifier', 'job.run', { argv: OK, preparation: 'forged' }))).toBe('denied: preparation');
    await f.dispatch('recovery-critic');
    expect(await f.exec('recovery-critic', 'artifact.read', { ref })).toMatchObject({ ref });
    expect(await f.exec('recovery-critic', 'artifact.read', { ref: done.job, challenge: 'X', stream: 'stdout' })).toMatchObject({ data: 'out', published: false });
  });

  it('each switched tool or key is refused without its switch and accepted with it', async () => {
    const run = async (budget: Partial<RunBudget>) => {
      const f = await fixture(budget);
      await f.dispatch('domain-solver');
      const { resource } = await f.exec('domain-solver', 'http.request', { url: f.url });
      await f.dispatch('recovery-critic');
      const calls: Record<(typeof SWITCHED)[number]['budget'], () => Promise<unknown>> = {
        allowHttpBatch: () => f.exec('domain-solver', 'http.batch', { requests: [{ url: f.url }, { url: f.url }] }),
        allowHttpBodyPacing: () => f.exec('domain-solver', 'http.request', { url: f.url, method: 'POST', body: 'abcd', body_pacing: { chunk_bytes: 2, interval_ms: 100 } }),
        allowAsyncJobs: () => f.exec('domain-solver', 'job.run', { argv: OK, wait_ms: 10_000 }),
        allowCriticSettledOutputRead: () => f.exec('recovery-critic', 'artifact.read', { ref: resource, challenge: 'X' })
      };
      const result: Record<string, string> = {};
      for (const { budget: key } of SWITCHED) result[key] = await messageOf(calls[key]());
      return result;
    };
    const refused = Object.fromEntries(SWITCHED.map(s => [s.budget, s.denial])) as Record<string, string>;
    const off = await run({});
    for (const [key, denial] of Object.entries(refused)) expect(off[key]!.startsWith(denial), `${key}: ${off[key]}`).toBe(true);
    // One switch at a time, so none of them opens another tool.
    for (const { budget } of SWITCHED) {
      const on = await run({ [budget]: true });
      expect(Object.fromEntries(Object.entries(on).map(([k, v]) => [k, v === 'allowed'])), budget).toEqual(Object.fromEntries(SWITCHED.map(s => [s.budget, s.budget === budget])));
    }
  });
});

// V16-2 (spec 2026-12-18 §4.1): UTF-8 byte ceilings of the shared rules and role files, frontmatter and newlines included.
// verifier.md and static-analyst.md are unchanged by V16-2; their ceilings pin the current files.
describe('V14-1C role files', () => {
  const ROLE_FILE_MAX_BYTES: Record<string, number> = {
    'product/AGENTS.md': 3_000,
    'product/opencode/agents/domain-solver.md': 4_500,
    'product/opencode/agents/coordinator.md': 4_000,
    'product/opencode/agents/recovery-critic.md': 3_500,
    'product/opencode/agents/verifier.md': 3_039,
    'product/opencode/agents/static-analyst.md': 2_000
  };
  const bytes = (path: string) => Buffer.byteLength(readFileSync(join(REPO, path), 'utf8'), 'utf8');
  const SLIMMED = ['product/AGENTS.md', 'product/opencode/agents/domain-solver.md', 'product/opencode/agents/coordinator.md', 'product/opencode/agents/recovery-critic.md'];
  const sum = (paths: string[]) => paths.reduce((total, path) => total + bytes(path), 0);

  it.each(Object.entries(ROLE_FILE_MAX_BYTES))('%s is more than 0 and at most %i bytes', (path, max) => {
    expect(bytes(path)).toBeGreaterThan(0);
    expect(bytes(path)).toBeLessThanOrEqual(max);
  });

  it('the shared rules and the three slimmed roles total at most 15,000 bytes', () => {
    expect(sum(SLIMMED)).toBeLessThanOrEqual(15_000);
  });

  it('with the unchanged Verifier, the shared rules and default roles total at most 18,039 bytes', () => {
    expect(sum([...SLIMMED, 'product/opencode/agents/verifier.md'])).toBeLessThanOrEqual(18_039);
  });
});
