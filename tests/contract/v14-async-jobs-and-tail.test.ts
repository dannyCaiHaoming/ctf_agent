import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { JOB_OUTPUT_LIMIT, stripExcerptsTail, TAIL_EXCERPT_DATA_BYTES } from '../../apps/launcher/src/job-tools.js';
import { acceptsArgs, createPluginHarness, schemaKeys } from './helpers/v2-plugin-test-harness.js';

// V14-2A contract tests: opt-in running job handles, cleanup when their execution ends, and the tail preview of interrupted jobs.
// Short local node processes only; no model, no container, no network.

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of cleanups.splice(0).reverse()) await f(); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v14-jobs-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const messageOf = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message);
const ASYNC = { allowAsyncJobs: true } as const;
const HANG = 'setInterval(() => {}, 1000);';

/** Native dispatch path: `dispatch` registers the task call that names the child session, then the child's first message binds it. */
function fixture(budget: Partial<RunBudget> = {}) {
  const root = tempDir(), store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanups.push(() => store.close());
  const agents = new Map<string, string>(), tasks: Array<{ callID: string; child: string }> = [];
  const client = { session: {
    get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
    messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' },
      parts: tasks.map(t => ({ type: 'tool', tool: 'task', callID: t.callID, state: { metadata: { sessionId: t.child } } })) }] }),
    children: async () => ({ data: [] }), abort: async () => ({ data: true }), promptAsync: async () => ({ data: undefined })
  } };
  const options = { client: client as never, runId: 'jobs', experienceStore: store, expiresAt: Date.now() + 3_600_000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 10, ...budget },
    challenges: ['X'].map(id => {
      const materialsDir = join(root, id, 'materials');
      mkdirSync(materialsDir, { recursive: true });
      return { id, title: null, target: null, reachability: null, materials: [], materialsDir };
    }) };
  const c = new ControlService(options as never);
  cleanups.push(() => c.stopAll('test'));
  c.bindRoot('root');
  let n = 0;
  const exec = (sid: string, tool: string, args: object) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
  const assign = (role: string, version?: string) => exec('root', 'challenge.assign', { role, challenge: 'X', ...(version ? { version } : {}) });
  const before = (callID: string, args: object) => c.handle('root', 'tool.before', { tool: 'task', callID, args }) as Promise<any>;
  const dispatch = async (child: string, { role = 'domain-solver', background = true, resume = false, version = undefined as string | undefined } = {}) => {
    const callID = `dispatch-${++n}`;
    agents.set(child, role); tasks.push({ callID, child });
    if (!resume && role !== 'recovery-critic') await assign(role, version);
    await before(callID, { subagent_type: role, background, ...(resume ? { task_id: child } : {}) });
    await c.handle(child, 'chat.message', { agent: role, messageID: `u-${callID}` });
    return execution(child).ref;
  };
  /** The latest execution of a child session. */
  const execution = (child: string) => c.executionSnapshot().filter(e => e.childID === child).at(-1)!;
  const complete = (child: string) => c.handle('root', 'chat.message', { agent: 'coordinator', messageID: `done-${++n}`, parts: [{ type: 'text', synthetic: true,
    text: `<task id="${child}" state="completed">\n<summary>Background task completed: [ctf:${execution(child).ref}]</summary>\n<result>synthetic</result>` }] });
  const write = (sid: string, path: string, content: string) => exec(sid, 'workspace.write', { path, content });
  const publish = async (sid: string, path: string) => (await exec(sid, 'artifact.publish', { source: 'file', path })).ref as string;
  const ops = (op: string) => c.audit.filter(r => r.op === op);
  /** Runs `script` as work/<name>, so that its text is in no job argument. */
  const job = async (sid: string, script: string, args: Record<string, unknown> = {}, callID = `j${++n}`) => {
    await write(sid, `work/${callID}.cjs`, script);
    return c.handle(sid, 'tool.execute', { tool: 'job.run', callID, messageID: `m-${callID}`, args: { argv: [process.execPath, `${callID}.cjs`], ...args } }) as Promise<any>;
  };
  const resource = (callID: string) => c.resourceSnapshot().find(r => r.callID === callID);
  const row = (callID: string) => store.allRecords('jobs', 'X').find((r: any) => r.call_id === callID || r.callID === callID) as any;
  return { c, root, options, store, exec, assign, before, dispatch, execution, complete, write, publish, ops, job, resource, row };
}


describe('V14-2A the running handle is opt-in', () => {
  it('is refused by default before a job admission, at the check and at the call', async () => {
    const f = fixture();
    await f.dispatch('s');
    const admitted = () => (f.c as any).admittedJobs as number;
    const refused = (args: object) => messageOf(f.exec('s', 'job.run', { argv: ['true'], ...args }));
    expect(await refused({ wait_ms: 0 })).toBe('denied: async jobs disabled');
    expect(await messageOf(f.c.handle('s', 'tool.before', { tool: 'ctf_job_run', callID: 'b1', args: { argv: ['true'], wait_ms: 0 } }))).toBe('denied: async jobs disabled');
    expect(f.ops('tool.execute').at(-1)).toMatchObject({ allow: false, detail: { denialCategory: 'policy' } });
    expect([admitted(), f.c.resourceSnapshot().filter(r => r.tool === 'job.run')]).toEqual([0, []]);
    // The two blocking forms are untouched, wait_ms beside completion included.
    expect(await f.job('s', "process.stdout.write('done')")).toMatchObject({ state: 'exited', exitCode: 0, excerpts: { stdout: { data: 'done' } } });
    expect(await f.job('s', "process.stdout.write('done')", { wait_ms: 0, completion: 'terminal' })).toMatchObject({ state: 'exited', excerpts: { stdout: { data: 'done' } } });
    expect(admitted()).toBe(2);
  });

  it('an explicit false is the same as absent', async () => {
    const f = fixture({ allowAsyncJobs: false });
    await f.dispatch('s');
    expect(await messageOf(f.exec('s', 'job.run', { argv: ['true'], wait_ms: 0 }))).toBe('denied: async jobs disabled');
  });

  it('both limits are validated before the admission, whichever of them sets the wait', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const bad = [{ wait_ms: 0, timeout_ms: 600_001 }, { wait_ms: 0, timeout_ms: 0 }, { wait_ms: -1 }, { wait_ms: 30_001 }, { wait_ms: 1.5 }, { wait_ms: '0' }, { timeout_ms: 5_000, wait_ms: 30_001, completion: 'terminal' }];
    for (const args of bad) expect(await messageOf(f.exec('s', 'job.run', { argv: ['true'], ...args })), JSON.stringify(args)).toBe('denied: tool timeout');
    expect(await messageOf(f.exec('s', 'job.run', { argv: ['true'], wait_ms: 0, completion: 'later' }))).toBe('denied: job completion');
    expect((f.c as any).admittedJobs).toBe(0);
  });

  it('the plugin gets a transport limit for the wait it asked for, not for the job', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const limit = async (args: object) => (await f.c.handle('s', 'tool.before', { tool: 'ctf_job_run', callID: `t${Math.random()}`.replace('0.', ''), args: { argv: ['true'], ...args } }) as any).rpcTimeoutMs;
    expect(await limit({ wait_ms: 0, timeout_ms: 600_000 })).toBe(5_000);
    expect(await limit({ wait_ms: 30_000 })).toBe(35_000);
    expect(await limit({ wait_ms: 0, timeout_ms: 20_000, completion: 'terminal' })).toBe(29_000);
    expect(await limit({ timeout_ms: 20_000 })).toBe(29_000);
  });

  it('a handle is returned while the job runs; job.read and job.cancel work on it and the call settles once', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const started = await f.job('s', `process.stdout.write('ready');${HANG}`, { wait_ms: 0, timeout_ms: 20_000 }, 'run');
    expect(started).toMatchObject({ state: 'running', exitCode: null });
    expect(started).not.toHaveProperty('excerpts');
    expect(f.resource('run')).toMatchObject({ state: 'active', job: started.job });
    expect(f.row('run').status).toBe('running');
    await vi.waitFor(async () => expect(Buffer.from((await f.exec('s', 'job.read', { job: started.job, stream: 'stdout' })).data, 'base64').toString()).toBe('ready'));
    expect(await f.exec('s', 'job.cancel', { job: started.job })).toMatchObject({ state: 'cancelled' });
    await vi.waitFor(() => expect(f.resource('run')).toMatchObject({ state: 'settled', result: 'cancelled' }));
    expect(f.ops('tool.settled').filter(r => (r.detail as any).callID === 'run')).toHaveLength(1);
    expect(f.row('run').status).toBe('cancelled');
  });

  it('a job that ends inside the wait returns its result directly', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    expect(await f.job('s', "process.stdout.write('quick')", { wait_ms: 20_000 })).toMatchObject({ state: 'exited', exitCode: 0 });
  });

  it('is never available to the Verifier, while its blocking form reaches the next check', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    await f.write('s', 'work/c.txt', 'candidate');
    const { version } = await f.exec('s', 'package.publish', { candidate: { ref: await f.publish('s', 'work/c.txt'), start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
    await f.dispatch('v', { role: 'verifier', version });
    const run = (args: object) => messageOf(f.exec('v', 'job.run', { argv: ['true'], preparation: 'none', ...args }));
    expect(await run({ wait_ms: 0 })).toBe('denied: job arguments');
    expect((f.c as any).admittedJobs).toBe(0);
    expect(await run({ wait_ms: 0, completion: 'terminal' })).toBe('denied: preparation');
  });
});

describe('V14-2A background jobs end with their execution', { timeout: 20_000 }, () => {
  it('completion cancels them, a resume is refused until that is done, and the late result stays with the execution that started it', async () => {
    const f = fixture(ASYNC);
    const first = await f.dispatch('s');
    // Ignores the polite signal, so that the cleanup takes observable time.
    const { job } = await f.job('s', `process.on('SIGTERM', () => {});process.stdout.write('armed');${HANG}`, { wait_ms: 0, timeout_ms: 60_000 }, 'run');
    await vi.waitFor(async () => expect(Buffer.from((await f.exec('s', 'job.read', { job, stream: 'stdout' })).data, 'base64').toString()).toBe('armed'));
    await f.complete('s');
    const resume = (callID: string) => messageOf(f.before(callID, { subagent_type: 'domain-solver', background: true, task_id: 's' }));
    expect(await resume('early')).toBe('denied: dispatch: previous execution cleanup still in progress');
    await vi.waitFor(() => expect((f.c as any).cleaningSessions.size).toBe(0), { timeout: 10_000 });
    expect(f.resource('run')).toMatchObject({ state: 'settled', result: 'cancelled', execution: first });
    const second = await f.dispatch('s', { resume: true });
    expect(second).not.toBe(first);
    expect(f.row('run')).toMatchObject({ status: 'cancelled', execution_ref: first, message_id: 'm-run' });
  });

  it('a result stored after the session was bound again keeps the identity of its start', async () => {
    const f = fixture(ASYNC);
    const first = await f.dispatch('s');
    await f.job('s', HANG, { wait_ms: 0 }, 'run');
    const finish = vi.spyOn(f.store, 'finish');
    // The binding now names another message and execution, as it would after a resume.
    (f.c as any).executions.get(first).state = 'completed';
    await f.dispatch('s', { resume: true });
    (f.c as any).resources.get('s/run').controller.abort('execution ended');
    await vi.waitFor(() => expect(f.resource('run')!.state).toBe('settled'));
    expect(finish.mock.calls.filter(([, status]) => status === 'cancelled').map(([scope]) => scope)).toMatchObject([{ execution: first, call: 'run', session: 's' }]);
  });

  it('a blocking job is not touched by the end of the execution: its open RPC owns it', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const work = f.job('s', HANG, { timeout_ms: 1_500 }, 'run').catch((e: Error) => e);
    await vi.waitFor(() => expect(f.resource('run')?.job).toBeTypeOf('string'));
    await f.complete('s');
    expect((f.c as any).cleaningSessions.size).toBe(0);
    expect(f.resource('run')!.state).toBe('active');
    await work;
    expect(f.resource('run')).toMatchObject({ state: 'settled', result: 'timed_out' });
  });

  it('stopAll returns only after the terminal result of a background job is stored and settled', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    await f.job('s', HANG, { wait_ms: 0 }, 'run');
    await f.c.stopAll('test');
    expect(f.resource('run')).toMatchObject({ state: 'settled', result: 'cancelled' });
    expect(f.row('run').status).toBe('cancelled');
  });

  it('a job that never started and a terminal result that cannot be read both leave nothing pending', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const pending = (callID: string) => Promise.race([(f.c as any).resourceTerminalDone.get(`s/${callID}`).then(() => 'resolved'), new Promise(r => setTimeout(r, 5_000, 'pending'))]);
    await expect(f.c.handle('s', 'tool.execute', { tool: 'job.run', callID: 'bad', args: { argv: [], wait_ms: 0 } })).rejects.toThrow('denied');
    expect(await pending('bad')).toBe('resolved');
    vi.spyOn((f.c as any).jobs, 'waitSettled').mockRejectedValueOnce(new Error('synthetic read failure'));
    await f.job('s', HANG, { wait_ms: 0 }, 'run');
    expect(await pending('run')).toBe('resolved');
    expect(f.resource('run')).toMatchObject({ state: 'unknown', result: 'cleanup_unknown' });
  });
});

describe('V14-2A tail preview of an interrupted job', { timeout: 20_000 }, () => {
  type Excerpt = { data: string; encoding: string; capturedLength: number; nextCursor: string | null; tail?: { offset: number; encoding: string; data: string; length: number; fromTruncatedStream: boolean } };
  /** Writes `bytes` (a JavaScript expression) to stdout, then hangs until the job limit. */
  async function interrupted(bytes: string, args: object = {}) {
    const f = fixture();
    await f.dispatch('s');
    const result = await f.job('s', `process.stdout.write(${bytes});${HANG}`, { timeout_ms: 1_500, ...args }, 'run');
    return { f, result, stdout: result.excerpts.stdout as Excerpt, stderr: result.excerpts.stderr as Excerpt };
  }
  const prefixEnd = (e: Excerpt) => Number(e.nextCursor);

  it('a timed-out job shows the end of its output after the prefix, for this reply only', async () => {
    // The last line never appears in the script text itself.
    const { f, result, stdout, stderr } = await interrupted("'x'.repeat(5000)+['LAST','LINE'].join('-')");
    expect(result.state).toBe('timed_out');
    expect(stdout.tail).toEqual({ offset: 5009 - 1024, encoding: 'utf8', data: `${'x'.repeat(1015)}LAST-LINE`, length: 1024, fromTruncatedStream: false });
    expect(stdout.tail!.offset).toBeGreaterThanOrEqual(prefixEnd(stdout));
    // An empty stream, or one that the prefix covers, has no tail.
    expect(stderr).not.toHaveProperty('tail');
    expect(f.row('run').result_json.excerpts.stdout).toMatchObject({ capturedLength: 5009 });
    for (const [name, stored] of [['history', f.store.allRecords('jobs', 'X')], ['audit', f.c.audit], ['resources', f.c.resourceSnapshot()]] as const) {
      expect(JSON.stringify(stored), name).not.toContain('LAST-LINE');
      expect(JSON.stringify(stored), name).not.toContain('"tail"');
    }
  });

  it('never overlaps the prefix when little is left, and is absent when nothing is', async () => {
    const short = (await interrupted("'y'.repeat(2148)")).stdout;
    expect(short.tail).toMatchObject({ offset: prefixEnd(short), length: 2148 - prefixEnd(short) });
    expect(short.tail!.length).toBeLessThan(TAIL_EXCERPT_DATA_BYTES);
    expect((await interrupted("'z'.repeat(100)")).stdout).not.toHaveProperty('tail');
  });

  it('starts on a codepoint boundary and stays within its JSON-encoded size', async () => {
    const wide = (await interrupted("'旗'.repeat(2000)")).stdout.tail!;
    expect(wide).toMatchObject({ encoding: 'utf8', data: '旗'.repeat(341), length: 1023, offset: 6000 - 1023 });
    const escaped = (await interrupted("'\\n'.repeat(5000)")).stdout.tail!;
    expect(escaped).toMatchObject({ encoding: 'utf8', data: '\n'.repeat(512), length: 512, offset: 5000 - 512 });
    expect(Buffer.byteLength(JSON.stringify(escaped.data)) - 2).toBe(TAIL_EXCERPT_DATA_BYTES);
  });

  it('binary output is the last 768 bytes as 1024 base64 characters', async () => {
    const tail = (await interrupted('Buffer.alloc(5000).map((_, i) => i % 256)')).stdout.tail!;
    expect(tail).toMatchObject({ encoding: 'base64', length: 768, offset: 5000 - 768 });
    expect(tail.data).toHaveLength(1024);
    expect(Buffer.from(tail.data, 'base64')).toEqual(Buffer.alloc(5000).map((_, i) => i % 256).subarray(5000 - 768));
  });

  it('says when the capture limit cut the stream, so that the end shown is not the real one', async () => {
    const { stdout } = await interrupted(`'t'.repeat(${JOB_OUTPUT_LIMIT + 5000})`, { timeout_ms: 3_000 });
    expect(stdout).toMatchObject({ truncated: true, capturedLength: JOB_OUTPUT_LIMIT });
    expect(stdout.tail).toMatchObject({ fromTruncatedStream: true, offset: JOB_OUTPUT_LIMIT - 1024, length: 1024 });
  });

  it('a cancelled job has one too; a job that exits by itself never does', async () => {
    const f = fixture();
    await f.dispatch('s');
    const work = f.job('s', `process.stdout.write('c'.repeat(4000), () => process.stderr.write('up'));${HANG}`, { timeout_ms: 20_000 }, 'run');
    await vi.waitFor(() => expect(f.resource('run')?.job).toBeTypeOf('string'));
    const job = f.resource('run')!.job!;
    await vi.waitFor(async () => expect((await f.exec('s', 'job.read', { job, stream: 'stderr' })).data).not.toBe(''));
    await f.exec('s', 'job.cancel', { job });
    expect(await work).toMatchObject({ state: 'cancelled', excerpts: { stdout: { tail: { length: 1024, offset: 4000 - 1024 } } } });
    const exited = await f.job('s', "process.stdout.write('e'.repeat(4000));process.exitCode = 3");
    expect(exited).toMatchObject({ state: 'exited', exitCode: 3 });
    expect(JSON.stringify(exited)).not.toContain('"tail"');
  });

  it('stripExcerptsTail removes only the tails and copies instead of changing its input', () => {
    const result = { state: 'timed_out', excerpts: { stdout: { data: 'a', tail: { data: 'b' } }, stderr: { data: '' } } };
    expect(stripExcerptsTail(result)).toEqual({ state: 'timed_out', excerpts: { stdout: { data: 'a' }, stderr: { data: '' } } });
    expect(result.excerpts.stdout.tail).toEqual({ data: 'b' });
    for (const other of [null, undefined, 'text', { state: 'running' }, { excerpts: null }]) expect(stripExcerptsTail(other)).toBe(other);
  });
});

describe('V14-2A plugin interface', () => {
  const plugin = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123', tools: ['job.run', 'artifact.read', 'challenge.assign'] });
  /** One argument judged by the registered tool schema, the other arguments minimal and valid (omitted when undefined). */
  const field = (tool: string, base: Record<string, unknown>, key: string) => (value: unknown) => acceptsArgs(tool, { ...base, ...(value === undefined ? {} : { [key]: value }) });

  it('job.run offers wait_ms within the host bounds and says that it is opt-in', () => {
    const description = plugin.description('job.run'), ok = field('job.run', { argv: ['true'] }, 'wait_ms');
    expect([undefined, 0, 30_000].map(ok)).toEqual([true, true, true]);
    expect([-1, 30_001, 1.5, '0', null].map(ok)).toEqual([false, false, false, false, false]);
    expect(schemaKeys('job.run')).toEqual(['argv', 'preparation', 'timeout_ms', 'wait_ms']);
    for (const phrase of ['wait_ms (0-30000, opt-in)', 'job.read/job.cancel', 'not complete evidence']) expect(description).toContain(phrase);
    expect(Buffer.byteLength(description, 'utf8')).toBe(452);
  });

  it('artifact.read offers challenge and stream; challenge.assign documents opt-in static-analyst within budget', () => {
    const description = plugin.description('artifact.read');
    expect(schemaKeys('artifact.read')).toEqual(['challenge', 'cursor', 'ref', 'stream']);
    expect([undefined, 'stdout', 'stderr', 'both'].map(field('artifact.read', { ref: 'r' }, 'stream'))).toEqual([true, true, true, false]);
    expect([undefined, 'X', '', 'x'.repeat(129)].map(field('artifact.read', { ref: 'r' }, 'challenge'))).toEqual([true, true, false, false]);
    expect(description).toContain('opt-in settled http/job');
    expect(Buffer.byteLength(description, 'utf8')).toBe(414);
    expect(plugin.description('challenge.assign')).toContain('opt-in static-analyst is read-only and may run in parallel');
    expect(Buffer.byteLength(plugin.description('challenge.assign'), 'utf8')).toBe(608);
  });
});
