import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlDenied, ControlService, CRITIC_SETTLED_READ_GENERIC_HINT, formatSalvageLine, SALVAGE_LINE_MAX_BYTES, type ExecutionSalvageSummary, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';

// V14-2C contract tests: opt-in Recovery Critic reads of settled output, and the inventory handed back with a locally stopped child.
// Synthetic data, short local processes and a loopback listener only; no model, no container, no external network.

const RUN = 'critic-run', SECRET = 'synthetic-v14-secret-0123456789';
const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of cleanups.splice(0).reverse()) await f(); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v14-critic-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const messageOf = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message);
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** Loopback target: /hold never answers, /binary is not text, /status/<n> sets the status, /long is several pages, the rest echoes a marker. */
async function target() {
  const server = createServer((req, res) => {
    const [, first, value] = req.url!.split('/');
    if (first === 'hold') return;
    if (first === 'status') res.statusCode = Number(value);
    res.end(first === 'binary' ? Buffer.from([0, 255, 254, 1]) : first === 'long' ? '旗'.repeat(30_000) : `body ${first} ${SECRET}`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Native dispatch path: `dispatch` registers the task call that names the child session, then the child's first message binds it. */
function fixture({ budget = {} as Partial<RunBudget>, url = null as string | null, promptAsync = async (_input: any): Promise<unknown> => ({ data: undefined }) } = {}) {
  const root = tempDir(), store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanups.push(() => store.close());
  const agents = new Map<string, string>(), tasks: Array<{ callID: string; child: string }> = [];
  const prompt = vi.fn(promptAsync);
  const client = { session: {
    get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
    messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' },
      parts: tasks.map(t => ({ type: 'tool', tool: 'task', callID: t.callID, state: { metadata: { sessionId: t.child } } })) }] }),
    children: async () => ({ data: [] }), abort: vi.fn(async () => ({ data: true })), promptAsync: prompt
  } };
  const options = { client: client as never, runId: RUN, experienceStore: store, expiresAt: Date.now() + 3_600_000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 10, ...budget },
    redactions: [SECRET], isolationNoticeAckMs: 1000,
    challenges: ['X', 'Y'].map(id => {
      const materialsDir = join(root, id, 'materials');
      mkdirSync(materialsDir, { recursive: true });
      return { id, title: null, target: url ? { protocol: 'http', url, host: '127.0.0.1', port: Number(new URL(url).port) } : null, reachability: null, materials: [], materialsDir };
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
  const http = async (sid: string, path: string) => (await exec(sid, 'http.request', { url: `${url}/${path}` })).resource as string;
  const job = (sid: string, script: string, args: object = {}) => exec(sid, 'job.run', { argv: [process.execPath, '-e', script], ...args });
  const read = (args: object) => exec('critic', 'artifact.read', args);
  const isolate = (child: string) => c.isolateChildReliabilityStop(child, 'model_request_timeout');
  const notice = (child: string, messageID: string) => c.handle('root', 'chat.message', { agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic: true,
    text: `<task id="${child}" state="error">\n<summary>Background task failed: [ctf:${execution(child).ref}]</summary>` }] }) as Promise<any>;
  return { c, root, client, prompt, exec, dispatch, execution, complete, write, publish, ops, http, job, read, isolate, notice };
}

describe('V14-2C Recovery Critic reads of settled output: off', { timeout: 20_000 }, () => {
  const V9_HINT = 'denied: artifact source. ref is an unpublished http/job resource, not a published artifact; recovery-critic artifact.read only reads published artifact refs (artifact.publish).';

  it('by default every V9-3 refusal and its text stays, with or without the new arguments', async () => {
    for (const budget of [{}, { allowCriticSettledOutputRead: false }]) {
      const f = fixture({ url: await target(), budget });
      await f.dispatch('s'); await f.dispatch('critic', { role: 'recovery-critic' });
      const ref = await f.http('s', 'plain');
      expect(await messageOf(f.read({ ref }))).toBe(V9_HINT);
      expect(await messageOf(f.read({ ref: 'missing' }))).toBe(new ControlDenied('artifact source').message);
      expect(await messageOf(f.read({ ref, challenge: 'X' }))).toBe(new ControlDenied('artifact source').message);
      expect(await f.exec('critic', 'progress.read', {})).not.toHaveProperty('criticSettledOutputRead');
    }
  });
});

describe('V14-2C Recovery Critic reads of settled output: on', { timeout: 20_000 }, () => {
  const budget = { allowCriticSettledOutputRead: true }, GENERIC = `denied: artifact source. ${CRITIC_SETTLED_READ_GENERIC_HINT}`;
  async function critic(extra: Partial<RunBudget> = {}) {
    const f = fixture({ url: await target(), budget: { ...budget, ...extra } });
    await f.dispatch('s'); await f.dispatch('critic', { role: 'recovery-critic' });
    return f;
  }

  it('reads a settled http body and both job streams, sanitized and marked as unpublished', async () => {
    const f = await critic();
    const ref = await f.http('s', 'plain');
    const page = await f.read({ ref, challenge: 'X' });
    expect(page).toMatchObject({ ref, challenge: 'X', published: false, sourceKind: 'http', snapshotFixed: false, originalComplete: true, encoding: 'utf8', sanitized: true, done: true, nextCursor: null });
    expect(page.data).toContain('body plain');
    const { job } = await f.job('s', `process.stdout.write('out ${SECRET}');process.stderr.write('err')`);
    expect(await f.read({ ref: job, challenge: 'X', stream: 'stdout' })).toMatchObject({ sourceKind: 'job', stream: 'stdout', published: false, snapshotFixed: false, data: expect.stringMatching(/^out /) });
    expect(await f.read({ ref: job, challenge: 'X', stream: 'stderr' })).toMatchObject({ stream: 'stderr', data: 'err' });
    const replies = JSON.stringify([page, await f.read({ ref: job, challenge: 'X', stream: 'stdout' })]);
    expect(replies).not.toContain(SECRET);
    expect(await f.exec('critic', 'progress.read', {})).toMatchObject({ criticSettledOutputRead: true });
  });

  it('pages text at codepoint boundaries and summarizes binary output without its bytes', async () => {
    const f = await critic();
    const ref = await f.http('s', 'long');
    let text = '', cursor: string | null = '0', pages = 0;
    while (cursor !== null && pages < 20) {
      const page: any = await f.read({ ref, challenge: 'X', cursor });
      expect(page.data).not.toContain('�');
      text += page.data; cursor = page.nextCursor; pages++;
    }
    expect(text).toBe('旗'.repeat(30_000));
    expect(pages).toBeGreaterThan(1);
    const binary = await f.read({ ref: await f.http('s', 'binary'), challenge: 'X' });
    expect(binary).toMatchObject({ published: false, encoding: 'summary', binary: true, done: true });
    expect(binary).not.toHaveProperty('data');
  });

  it('an ended job with a non-zero exit or its own time limit is readable; its published copy reads as a publication', async () => {
    const f = await critic();
    const failed = await f.job('s', "process.stdout.write('why');process.exitCode = 2");
    expect(await f.read({ ref: failed.job, challenge: 'X', stream: 'stdout' })).toMatchObject({ data: 'why', originalComplete: true });
    const { ref } = await f.exec('s', 'artifact.publish', { source: 'job', job: failed.job, stream: 'stdout' });
    for (const args of [{ ref }, { ref, challenge: 'X' }]) {
      const page = await f.read(args);
      expect(page).toMatchObject({ ref, challenge: 'X', data: 'why' });
      expect(page).not.toHaveProperty('published', false);
    }
  });

  it('items of a batch that ran to its end are readable; those of an aborted batch are not, although one had answered', async () => {
    const f = await critic({ allowHttpBatch: true });
    const url = (f.c as any).options.challenges[0].target.url as string;
    const batch = (paths: string[], timeout_ms: number) => f.exec('s', 'http.batch', { requests: paths.map(path => ({ url: `${url}/${path}` })), timeout_ms });
    const whole = await batch(['one', 'two'], 10_000);
    expect(await f.read({ ref: whole.results[1].resource, challenge: 'X' })).toMatchObject({ sourceKind: 'http', data: expect.stringContaining('body two') });
    const partial = await batch(['three', 'hold'], 600);
    expect(partial.results.map((r: any) => r.ok)).toEqual([true, false]);
    expect(f.c.resourceSnapshot().filter(r => r.tool === 'http.batch').map(r => r.result)).toEqual(['completed', 'timeout']);
    expect(await messageOf(f.read({ ref: partial.results[0].resource, challenge: 'X' }))).toBe(GENERIC);
  });

  it('every failure gets one text, so a refusal never tells which refs exist', async () => {
    const f = await critic({ allowAsyncJobs: true });
    const http = await f.http('s', 'plain');
    const { job } = await f.job('s', "process.stdout.write('x')");
    const { job: running } = await f.job('s', 'setInterval(() => {}, 1000)', { wait_ms: 0 });
    const outputs = (f.c as any).outputSources as Map<string, any>;
    outputs.set('other-run', { ...outputs.get(http), source: { ...outputs.get(http).source, run: 'another' } });
    outputs.set('other-kind', { ...outputs.get(http), source: { ...outputs.get(http).source, kind: 'file' } });
    outputs.set('outside', { ...outputs.get(http), source: { ...outputs.get(http).source, challenge: 'Q' } });
    const artifact = await f.write('s', 'work/a.txt', 'artifact body').then(() => f.exec('s', 'artifact.publish', { source: 'file', path: 'work/a.txt' }));
    const cases: Array<[string, unknown]> = [
      ['unknown ref', { ref: 'missing', challenge: 'X' }], ['no challenge', { ref: http }], ['wrong challenge', { ref: http, challenge: 'Y' }], ['challenge outside the run', { ref: 'outside', challenge: 'Q' }],
      ['another run', { ref: 'other-run', challenge: 'X' }], ['another kind', { ref: 'other-kind', challenge: 'X' }], ['running job', { ref: running, challenge: 'X', stream: 'stdout' }],
      ['job without stream', { ref: job, challenge: 'X' }], ['job with another stream', { ref: job, challenge: 'X', stream: 'both' }], ['http with stream', { ref: http, challenge: 'X', stream: 'stdout' }],
      ['negative cursor', { ref: http, challenge: 'X', cursor: '-1' }], ['cursor past the end', { ref: http, challenge: 'X', cursor: '999999' }], ['numeric cursor', { ref: http, challenge: 'X', cursor: 0 }],
      ['extra argument', { ref: http, challenge: 'X', limit: 1 }], ['non-string ref', { ref: [http], challenge: 'X' }], ['non-string challenge', { ref: http, challenge: ['X'] }], ['no ref', {}],
      ['published ref of another challenge', { ref: artifact.ref, challenge: 'Y' }], ['published ref with stream', { ref: artifact.ref, stream: 'stdout' }]
    ];
    for (const [name, args] of cases) expect(await messageOf(f.read(args as object)), name).toBe(GENERIC);
    // A published artifact whose stored bytes changed is refused as well.
    expect(await f.read({ ref: artifact.ref })).toMatchObject({ data: 'artifact body' });
    writeFileSync(join(f.root, 'X', artifact.path), 'changed body!');
    expect(await messageOf(f.read({ ref: artifact.ref }))).toBe(GENERIC);
    // The audit keeps the bare code and its class, never the hint or the ref.
    const denials = f.c.audit.filter(r => r.sessionID === 'critic' && r.op === 'tool.execute' && !r.allow);
    expect(new Set(denials.map(r => r.reason))).toEqual(new Set(['denied: artifact source']));
    expect(new Set(denials.map(r => (r.detail as any).denialCategory))).toEqual(new Set(['artifact_source']));
    expect(GENERIC.length).toBeLessThanOrEqual(400);
  });

  it('a cleanup that was ever unknown, or a cancelled call, leaves the output unreadable even after a late confirmation', async () => {
    const f = await critic({ allowAsyncJobs: true });
    const { job } = await f.job('s', 'setInterval(() => {}, 1000)', { wait_ms: 0 });
    const resource = [...(f.c as any).resources.values()].find((r: any) => r.job === job);
    (f.c as any).settleResource(resource, 'cleanup_unknown');
    expect(await messageOf(f.read({ ref: job, challenge: 'X', stream: 'stdout' }))).toBe(GENERIC);
    await f.exec('s', 'job.cancel', { job });
    await vi.waitFor(() => expect(resource.state).toBe('settled'));
    expect(await messageOf(f.read({ ref: job, challenge: 'X', stream: 'stdout' }))).toBe(GENERIC);
  });

  it('gives a solver nothing new: it keeps its own reads and may not pass the new arguments', async () => {
    const f = await critic();
    const ref = await f.http('s', 'plain');
    expect(await messageOf(f.exec('s', 'artifact.read', { ref, challenge: 'X' }))).toBe('denied: artifact arguments');
    expect(await messageOf(f.exec('s', 'artifact.read', { ref }))).toBe(new ControlDenied('artifact source').message);
  });
});

describe('V14-2C inventory of a locally stopped child', { timeout: 20_000 }, () => {
  const on = { allowIsolationSalvageSummary: true, maxChildReliabilityStops: 4 };
  const CAP = { solverClosureAfterModelCalls: 1, solverClosureGraceCalls: 1 };
  const LINE = /^salvage\(exec=[0-9a-f-]{36}\): pub=\d+ wb=\d+ http=\d+\/\d+ job=\d+\/\d+\/\d+ unk=\d+/;
  /** A child with one publication, one workbook entry, two http answers, one failed request and two ended jobs. */
  async function worked(budget: Partial<RunBudget>, background = true, options: { promptAsync?: (input: any) => Promise<unknown> } = {}) {
    const f = fixture({ url: await target(), budget: { ...on, ...budget }, ...options });
    await f.dispatch('s', { background });
    await f.write('s', 'work/a.txt', `content ${SECRET}`);
    const ref = await f.publish('s', 'work/a.txt');
    await f.exec('s', 'recon.note', { slot: 'facts', text: 'synthetic observation' });
    await f.http('s', 'status/200'); await f.http('s', 'status/404');
    await f.exec('s', 'http.request', { url: `${(f.c as any).options.challenges[0].target.url}/hold`, timeout_ms: 200 }).catch(() => undefined);
    await f.job('s', `process.stdout.write('${SECRET}')`); await f.job('s', 'process.exitCode = 3');
    return { ...f, ref, line: (extra = '') => `salvage(exec=${f.execution('s').ref}): pub=1 wb=1 http=2/1 job=2/0/0 unk=0${extra} refs=[${ref}]` };
  }
  const summary = { published: 1, workbookEntries: 1, http: { ok: 2, failed: 1, statusCodes: { 200: 1, 404: 1 } }, job: { exited: 2, timedOut: 0, other: 0, exitCodes: [0, 3] }, cleanupUnknown: 0 };

  it('isolation: the wake carries the sealed line and is still received as one completion notice', async () => {
    const f = await worked({});
    await f.isolate('s');
    const text = f.prompt.mock.calls[0]![0].parts[0].text as string;
    expect(text).toContain(`\n${f.line()}\n</background-result>`);
    expect(f.ops('model.child_isolated')).toMatchObject([{ allow: true, detail: { salvage: { execution: f.execution('s').ref, publishedRefs: [f.ref], ...summary } } }]);
    const reply = await f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'wake-1', parts: f.prompt.mock.calls[0]![0].parts }) as any;
    expect(reply.completionDisplays).toHaveLength(1);
    expect(reply.completionDisplays[0]).toMatchObject({ ref: f.execution('s').ref, localStop: { refs: [f.ref] } });
    // The line is in the text already, so it is not repeated beside it.
    expect(reply.completionDisplays[0]).not.toHaveProperty('salvage');
    expect(JSON.stringify([text, f.ops('model.child_isolated'), f.ops('task.result')])).not.toContain(SECRET);
    expect(() => structuredClone(f.c.executionSnapshot())).not.toThrow();
  });

  it('closure cap: the wake and the settled audit record carry it', async () => {
    const f = await worked(CAP);
    for (let i = 0; i < 2; i++) await f.c.handle('s', 'model.call', { agent: 'domain-solver', messageID: 'u' });
    expect(await messageOf(f.c.handle('s', 'model.call', { agent: 'domain-solver', messageID: 'u' }))).toBe('denied: solver closure: grace budget exhausted');
    await vi.waitFor(() => expect(f.ops('solver.closure.cap.settled')).toHaveLength(1));
    expect(f.ops('solver.closure.cap.settled')[0]).toMatchObject({ allow: true, detail: { challengeId: 'X', execution: f.execution('s').ref, stopState: 'stopped', salvage: summary } });
    await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledTimes(1));
    expect(f.prompt.mock.calls[0]![0].parts[0].text).toContain(f.line());
  });

  it('a native notice during the stop is answered at once from the current counts, and the sealed record follows unchanged by it', async () => {
    const f = await worked({ allowAsyncJobs: true });
    await f.job('s', 'setInterval(() => {}, 1000)', { wait_ms: 0 });
    let release!: () => void;
    f.client.session.abort.mockImplementationOnce(() => new Promise(r => { release = () => r({ data: true }); }));
    const stopping = f.isolate('s');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const { completionDisplays: [display] } = await f.notice('s', 'native-1');
    expect(display.salvage).toMatch(LINE);
    expect(display.salvage).toContain(' stop_pending=true');
    release();
    await stopping;
    expect(f.ops('model.child_isolated')).toMatchObject([{ detail: { salvage: { job: { exited: 2, other: 1 } } } }]);
    expect((f.ops('model.child_isolated')[0]!.detail as any).salvage).not.toHaveProperty('stopPending');
    expect((f.ops('task.result')[0]!.detail as any).salvage).toBe(display.salvage);
    expect(f.ops('model.child_isolated.wake')).toMatchObject([{ detail: { outcome: 'already_delivered' } }]);
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it('a synchronous hand-back does not wait for the child stop', async () => {
    const f = await worked({}, false);
    let release!: () => void;
    f.client.session.abort.mockImplementationOnce(() => new Promise(r => { release = () => r({ data: true }); }));
    const stopping = f.isolate('s');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const callID = f.execution('s').callID;
    const reply = await f.c.handle('root', 'tool.after', { tool: 'task', callID, metadata: { sessionId: 's', parentSessionId: 'root' }, output: '<task id="s" state="error">aborted</task>' }) as any;
    expect(reply.syncDisplay).toMatchObject({ callID, salvage: f.line(' stop_pending=true') });
    release();
    await stopping;
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it('a failed child stop is stated, and counts stay those of the moment', async () => {
    const f = await worked(CAP);
    for (let i = 0; i < 2; i++) await f.c.handle('s', 'model.call', { agent: 'domain-solver', messageID: 'u' });
    vi.spyOn(f.c as any, 'stopChild').mockRejectedValue(new Error('synthetic stop failure'));
    await messageOf(f.c.handle('s', 'model.call', { agent: 'domain-solver', messageID: 'u' }));
    await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledTimes(1));
    expect(f.prompt.mock.calls[0]![0].parts[0].text).toContain(f.line(' stop_failed=true'));
    expect(f.ops('solver.closure.cap.settled')).toMatchObject([{ allow: false, reason: 'stop failed', detail: { salvage: { stopFailed: true, ...summary } } }]);
    vi.restoreAllMocks();
  });

  it('a call whose cleanup stays unknown is counted as such, and a late confirmation does not move it', async () => {
    const f = await worked({ allowAsyncJobs: true });
    const { job } = await f.job('s', 'setInterval(() => {}, 1000)', { wait_ms: 0 });
    const resource = [...(f.c as any).resources.values()].find((r: any) => r.job === job);
    (f.c as any).settleResource(resource, 'cleanup_unknown');
    await f.isolate('s');
    expect(resource.state).toBe('settled');
    expect(f.ops('model.child_isolated')).toMatchObject([{ detail: { salvage: { ...summary, cleanupUnknown: 1 } } }]);
  });

  it('off by default: no line, no new audit fields, and the notice text of before', async () => {
    const f = await worked({ allowIsolationSalvageSummary: undefined, ...CAP });
    await f.isolate('s');
    expect(f.prompt.mock.calls[0]![0].parts[0].text).toBe(`<background-result kind="subagent" sessionID="s" state="error" description="[ctf:${f.execution('s').ref}]">\n` +
      'Host isolated background child session (child_model_request_timeout). Check workbook, publications and remaining budget before deciding next step.\n</background-result>');
    expect(JSON.stringify(f.c.audit)).not.toContain('salvage');
    expect(f.ops('solver.closure.cap.settled')).toEqual([]);
    expect((f.c as any).salvageReady.size).toBe(0);
  });

  it('the line never exceeds its byte cap: refs go first, counts are clamped, and the fixed part stays whole', () => {
    const ref = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const s: ExecutionSalvageSummary = { execution: ref(0), published: 9, publishedRefs: Array.from({ length: 9 }, (_, i) => ref(i + 1)), workbookEntries: 2, http: { ok: 3, failed: 4, statusCodes: {} },
      job: { exited: 5, timedOut: 6, other: 7, exitCodes: [] }, cleanupUnknown: 8 };
    const line = formatSalvageLine(s);
    expect(line).toBe(`salvage(exec=${ref(0)}): pub=9 wb=2 http=3/4 job=5/6/7 unk=8 refs=[${[1, 2, 3, 4].map(ref).join(',')}]`);
    const huge = 10 ** 15;
    const worst = formatSalvageLine({ ...s, published: huge, workbookEntries: huge, http: { ok: huge, failed: huge, statusCodes: {} }, job: { exited: huge, timedOut: huge, other: huge, exitCodes: [] }, cleanupUnknown: huge, stopPending: true, stopFailed: true });
    expect(worst).toContain('unk=999999 stop_pending=true stop_failed=true');
    for (const text of [line, worst]) { expect(Buffer.byteLength(text)).toBeLessThanOrEqual(SALVAGE_LINE_MAX_BYTES); expect(text).not.toContain('\n'); }
    expect(formatSalvageLine({ ...s, publishedRefs: [] })).not.toContain('refs=');
  });

  it('the status table keeps at most eight keys, folding the rarest code into other', async () => {
    const f = fixture({ url: await target(), budget: on });
    await f.dispatch('s');
    for (const status of [200, 200, 201, 202, 203, 206, 400, 401, 403, 404]) await f.http('s', `status/${status}`);
    await f.isolate('s');
    const { statusCodes, ok } = (f.ops('model.child_isolated')[0]!.detail as any).salvage.http;
    expect(Object.keys(statusCodes).length).toBeLessThanOrEqual(8);
    expect([ok, Object.values(statusCodes as Record<string, number>).reduce((a, b) => a + b, 0), statusCodes['200']]).toEqual([10, 10, 2]);
    expect(statusCodes.other).toBeGreaterThan(1);
    expect(jsonBytes(statusCodes)).toBeLessThan(200);
  });
});
