import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCtfAgentHooks } from '../../apps/opencode-plugin/src/index.js';

const fake = vi.hoisted(() => ({ start: vi.fn(), failWrite: '' }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fake.start }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
    if (fake.failWrite && String(args[0]).endsWith(fake.failWrite)) throw new Error('injected write failure');
    return fs.writeFile(...args);
  } };
});
import { launch, ROOT_CONTINUATION_MESSAGE } from '../../apps/launcher/src/launch.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';

const SECRET = 'fictional-evidence-key-0123456789';
const msg = (sessionID: string) => ({ info: { id: `msg-${sessionID}`, sessionID, role: 'assistant', agent: 'coordinator',
  tokens: { input: 400, output: 150, reasoning: 50 }, parentID: `user-${sessionID}`, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: SECRET }] });
const user = (id: string) => ({ info: { id: `user-${id}`, role: 'user', time: { created: 1 } },
  parts: id === 'root' ? [{ type: 'tool', tool: 'task', callID: 'dispatch', state: { metadata: { sessionId: 'child' } } }] : [] });
let rootSequence: unknown[][] | undefined;
let dir: string;
let mode: string;
let reads: number;
let childGets: number;
let config: { plugin: Array<[string, { controlUrl: string; controlToken: string }]> };
let client: ReturnType<typeof makeClient>;
let close: ReturnType<typeof vi.fn>;
const error = (text: string) => new Error(`${text}: ${SECRET}`);
function makeClient() {
  return { app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) }, session: {
    create: async () => ({ data: { id: 'root' } }),
    promptAsync: async () => ({}),
    get: async ({ sessionID }: { sessionID: string }) => {
      if (sessionID === 'child' && ++childGets > 1 && mode === 'export') throw error('child export failed');
      const childRole = mode === 'recon-cap' ? 'recon' : 'domain-solver';
      return { data: { id: sessionID, parentID: sessionID === 'root' ? undefined : 'root', agent: childRole, title: sessionID } };
    },
    children: async ({ sessionID }: { sessionID: string }) => {
      if (mode === 'children') throw error('children failed');
      return { data: sessionID === 'root' ? [{ id: 'child' }, ...(['export', 'abort', 'unbound', 'unbound-missing'].includes(mode) ? [{ id: 'other' }] : [])] : [] };
    },
    messages: async ({ sessionID }: { sessionID: string }) => {
      if (sessionID === 'root' && rootSequence) return { data: rootSequence[Math.min(reads++, rootSequence.length - 1)] };
      if (sessionID === 'root' && ++reads >= 3 && (mode === 'usage' || mode === 'missing')) throw error('usage failed');
      if ((mode === 'messages' && sessionID === 'child') || (mode === 'unbound-missing' && sessionID === 'other')) throw error('child messages failed');
      if (mode === 'zeroed' && reads >= 3 && sessionID === 'root') return { data: [user(sessionID), { ...msg(sessionID), info: { ...msg(sessionID).info, tokens: { input: 0, output: 0, reasoning: 0 }, error: { name: 'MessageAbortedError' } } }] };
      return { data: sessionID === 'other' && mode !== 'unbound' ? [] : mode === 'missing' ? [] : [user(sessionID), msg(sessionID)] };
    },
    status: async () => { if (mode === 'status') throw error('status failed'); return { data: { root: { type: 'idle' }, child: { type: 'busy' } } }; },
    abort: vi.fn(async ({ sessionID }: { sessionID: string }) => {
      if (mode === 'abort' && sessionID === 'child') throw error('abort failed');
      return { data: true };
    })
  } };
}
beforeEach(async () => {
  dir = realpathSync(await mkdtemp(join(tmpdir(), 'launch-evidence-')));
  rootSequence = undefined; mode = ''; reads = 0; childGets = 0; fake.failWrite = '';
  process.env.LAUNCH_EVIDENCE_TEST_KEY = SECRET;
  await writeFile(join(dir, 'opencode.json'), JSON.stringify({ model: 'fake/model', provider: { fake: {
    npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:LAUNCH_EVIDENCE_TEST_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {} }
  } } }));
  await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'offline', statement: 'fixture' }] }));
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 'test', opencode: { configPath: 'opencode.json' }, challenges: 'challenges.json', reference: { enabled: false },
    budget: { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 1, maxObservableTokens: 10000 }, os: { platform: 'macos' } }));
  client = makeClient(); close = vi.fn(async () => { if (mode === 'close') throw error('close failed'); });
  fake.start.mockImplementation(async (options: { config: typeof config }) => { config = options.config; return { client, close, version: 'fake-sdk-1' }; });
});
afterEach(async () => { vi.restoreAllMocks();fake.failWrite = ''; delete process.env.LAUNCH_EVIDENCE_TEST_KEY; await rm(dir, { recursive: true, force: true }); });
async function run(failInStart = false, deadlineMs?: number, product?: string) {
  const childRole = mode === 'recon-cap' ? 'recon' : 'domain-solver';
  return launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', deadlineMs, ...(product ? { product } : {}), onStarted: async ({ rootId }) => {
    const opts = config.plugin[0]![1];
    const hooks = createCtfAgentHooks({ ...opts, tools: [] });
    await hooks['chat.params']!({ sessionID: rootId, agent: 'coordinator', model: { providerID: 'fake', id: 'model' } } as never, { maxOutputTokens: 1000 } as never);
    await fetch(opts.controlUrl, { method: 'POST', headers: { authorization: `Bearer ${opts.controlToken}` },
      body: JSON.stringify({ sessionID: rootId, operation: 'tool.execute', input: { tool: 'challenge.assign', args: { role: childRole, challenge: 'offline' } } }) });
    await hooks['tool.execute.before']!({ sessionID: rootId, tool: 'task', callID: 'dispatch' }, { args: { subagent_type: childRole } });
    if (mode !== 'pending') {
      await hooks['chat.message']!({ sessionID: 'child', agent: childRole } as never, {} as never);
      if (mode === 'recon-cap') {
        const turn = () => hooks['chat.params']!({ sessionID: 'child', agent: 'recon', model: { providerID: 'fake', id: 'model' } } as never, { maxOutputTokens: 1000 } as never);
        await turn(); await turn();
        await expect(hooks['tool.execute.before']!({ sessionID: 'child', tool: 'ctf_job_run', callID: 'pre-cap' }, { args: { argv: ['true'] } })).resolves.toBeUndefined();
        await turn();
        await expect(hooks['tool.execute.before']!({ sessionID: 'child', tool: 'ctf_job_run', callID: 'closure' }, { args: { argv: ['true'] } })).rejects.toThrow('recon closure: exploration disabled');
        await turn(); await turn();
        await expect(turn()).rejects.toThrow(/recon closure.*exhausted/);
      }
      const output = {title:'done', output:'native terminal', metadata:{parentSessionId:rootId, sessionId:'child'}};
      await hooks['tool.execute.after']!({ sessionID: rootId, tool: 'task', callID: 'dispatch', args: {} }, output);
      if (mode === 'recon-cap') expect(output.output).toContain('recon closure: model-call budget exhausted');
    }
    if (failInStart) throw error('original run failed');
  } });
}
const json = async (name: string) => JSON.parse(await readFile(join(dir, 'runs/run', name), 'utf8'));
async function checkEvidence() {
  for (const name of ['bindings.json', 'admissions.json', 'control-audit.json', 'assets.json', 'sessions.json']) await json(`evidence/${name}`);
  const progressJsonl = await readFile(join(dir, 'runs/run/progress.jsonl'), 'utf8');
  const progressMarkdown = await readFile(join(dir, 'runs/run/progress.md'), 'utf8');
  expect(progressJsonl.trim().split('\n').length).toBeGreaterThan(0);
  expect(progressMarkdown).toContain('## Recovery Critic 判斷');
  expect(progressJsonl).not.toContain(SECRET);
  expect(progressMarkdown).not.toContain(SECRET);
  expect((await json('evidence/admissions.json')).some((r: { allow: boolean }) => r.allow)).toBe(true);
  for (const folder of ['state', 'evidence']) for (const name of await readdir(join(dir, 'runs/run', folder))) {
    expect(await readFile(join(dir, 'runs/run', folder, name), 'utf8')).not.toContain(SECRET);
  }
  return json('state/run.json');
}
describe('launch failure evidence with SDK stand-in only', () => {
  it('wires optional profile recon budgets through launch into real host admission and plugin denial messages', async () => {
    mode = 'recon-cap';
    const path = join(dir, 'profile.json'), profile = JSON.parse(await readFile(path, 'utf8'));
    profile.budget.reconMaxModelCalls = 5; profile.budget.reconClosureReserve = 2;
    await writeFile(path, JSON.stringify(profile));
    // Historical recon-cap wiring test: use a temporary product copy with recon enabled so production product/ keeps recon disabled.
    const reconProduct = join(dir, 'product-recon-enabled');
    await cp(join(process.cwd(), 'product'), reconProduct, { recursive: true });
    const cfgPath = join(reconProduct, 'opencode', 'opencode.json');
    const cfg = JSON.parse(await readFile(cfgPath, 'utf8'));
    delete cfg.agent.recon.disable;
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2));
    expect(await run(false, undefined, reconProduct)).toMatchObject({ code: 0, status: 'completed' });
    const executions = await json('evidence/task-executions.json');
    expect(executions[0]).toMatchObject({ role: 'recon', state: 'cancelled', recon: { admittedTurns: 5, state: 'exhausted' }, resultFacts: { completeness: 'unknown' } });
    const audit = await json('evidence/control-audit.json');
    expect(audit.filter((r: { op: string }) => r.op === 'recon.admitted')).toHaveLength(5);
    expect(audit.some((r: { op: string }) => r.op === 'tool.registered')).toBe(false);
  });
  it('wires optional profile HTTP limits through launch into the written ledger', async () => {
    const path = join(dir, 'profile.json'), profile = JSON.parse(await readFile(path, 'utf8'));
    profile.budget.httpRatePerSecond = 0.5; profile.budget.httpBurst = 3; profile.budget.maxHttpHops = 7;
    await writeFile(path, JSON.stringify(profile));
    expect(await run()).toMatchObject({ code: 0, status: 'completed' });
    expect((await json('evidence/http-ledger.json')).limits).toEqual({ perSecond: 0.5, burst: 3, maxHopsPerRun: 7 });
  });
  it('keeps normal success and complete reported usage', async () => {
    expect(await run()).toMatchObject({ code: 0, status: 'completed' });
    const record = await checkEvidence();
    expect(record.usageTotal).toMatchObject({ availability: 'reported', input_tokens: 800, output_tokens: 300, reasoning_tokens: 100, lowerBound: false });
    expect(record.opencodeVersion).toBe('fake-sdk-1');
  });
  it('retains admitted calls and known usage after SDK read failure', async () => {
    mode = 'usage';
    expect(await run()).toMatchObject({ code: 1, status: 'failed' });
    const record = await checkEvidence();
    expect(record.usageTotal.input_tokens).toBeGreaterThanOrEqual(400);
    expect(record.usageTotal.lowerBound).toBe(true);
    expect(JSON.stringify(record.timeline)).toContain('usage failed');
  });
  it.each(['children', 'export'])('continues other bound sessions after %s failure', async fault => {
    mode = fault;
    expect(await run()).toMatchObject({ code: 1, status: 'failed' });
    const record = await checkEvidence();
    expect(JSON.stringify(record.timeline)).toContain(fault === 'children' ? 'children failed' : 'child export failed');
    expect(await json('evidence/messages-root.json')).toHaveLength(2);
    if (fault === 'export') expect(await json('evidence/messages-other.json')).toEqual([]);
    const sessions = await json('evidence/sessions.json');
    expect(sessions.find((s: { id: string }) => s.id === 'child').status).toBe('busy');
  });
  it('does not settle while a dispatch remains pending', async () => {
    mode = 'pending';
    expect((await run(false, 20)).status).toBe('deadline_exceeded');
    expect((await json('state/run.json')).rootResult.completeness).toBe('complete');
  });
  it('keeps original and close errors plus memory evidence', async () => {
    mode = 'close';
    expect(await run(true)).toMatchObject({ code: 1, status: 'failed' });
    const record = await checkEvidence();
    expect(JSON.stringify(record.timeline)).toContain('original run failed');
    expect(JSON.stringify(record.timeline)).toContain('close failed');
    expect(record.model).toBe('fake/model');
    expect(record.configSha256).toMatch(/^[a-f0-9]{64}$/);
  });
  it('records real per-session abort results and continues remaining aborts', async () => {
    mode = 'abort';
    expect(await run()).toMatchObject({ code: 1, status: 'failed' });
    await checkEvidence();
    expect(client.session.abort.mock.calls.map(([p]) => p.sessionID)).toContain('other');
    const audit = await json('evidence/control-audit.json');
    expect(audit.some((r: { op: string; sessionID: string; allow: boolean }) => r.op === 'aborted' && r.sessionID === 'child' && !r.allow)).toBe(true);
    expect(audit.some((r: { op: string; allow: boolean; detail?: { sessions?: string[] } }) => r.op === 'aborted' && r.allow && r.detail?.sessions?.includes('child'))).toBe(false);
  });
  it('does not fabricate messages or idle status when export reads fail', async () => {
    mode = 'messages';
    expect(await run()).toMatchObject({ code: 1, status: 'failed' });
    const record = await checkEvidence();
    expect(record.usageTotal.lowerBound).toBe(true);
    expect(await readdir(join(dir, 'runs/run/evidence'))).not.toContain('messages-child.json');
    expect(await json('evidence/messages-root.json')).toHaveLength(2);
    mode = 'status';
    // Use another output directory for a separate failed-status run.
    await rm(join(dir, 'runs'), { recursive: true }); reads = 0; childGets = 0;
    expect(await run()).toMatchObject({ code: 1, status: 'failed' });
    const sessions = await json('evidence/sessions.json');
    expect(sessions.every((s: { status: string }) => s.status === 'unavailable')).toBe(true);
  });
  it('keeps retained message consumption in the actual run file after abort zeroes it', async () => {
    mode = 'zeroed';
    expect(await run()).toMatchObject({ code: 1, status: 'failed' });
    const record = await checkEvidence();
    expect(record.usageTotal).toMatchObject({ input_tokens: 800, output_tokens: 300, reasoning_tokens: 100, lowerBound: true });
  });
  it('marks completely missing usage unavailable in the run file', async () => {
    mode = 'missing';
    expect(await run(true)).toMatchObject({ code: 1, status: 'failed' });
    const record = await checkEvidence();
    expect(record.usageTotal).toMatchObject({ availability: 'unavailable', lowerBound: true });
  });
  it('includes known SDK descendant usage even if the descendant never bound', async () => {
    mode = 'unbound';
    expect(await run()).toMatchObject({ code: 0, status: 'completed' });
    const record = await checkEvidence();
    expect(record.usageTotal).toMatchObject({ input_tokens: 1200, output_tokens: 450, reasoning_tokens: 150 });
  });
  it('marks total as a lower bound if an unbound descendant export fails', async () => {
    mode = 'unbound-missing';
    expect(await run()).toMatchObject({ code: 1, status: 'failed' });
    const record = await checkEvidence();
    expect(record.usageTotal).toMatchObject({ input_tokens: 800, lowerBound: true });
    expect(await readdir(join(dir, 'runs/run/evidence'))).not.toContain('messages-other.json');
  });
  it('marks the run failed when the final progress report cannot be written but keeps existing evidence', async () => {
    fake.failWrite = '/progress.md';
    expect(await run()).toMatchObject({ code: 1, status: 'failed' });
    expect(await json('evidence/assets.json')).toHaveProperty('productRevision');
    expect(await readFile(join(dir, 'runs/run/progress.jsonl'), 'utf8')).not.toContain(SECRET);
    const record = await json('state/run.json');
    expect(record.status).toBe('failed');
    expect(record.jobRunner).toBe('host');
    expect(JSON.stringify(record.timeline)).toContain('injected write failure');
  });
  it('continues evidence writes and records a single-file write failure', async () => {
    fake.failWrite = '/admissions.json';
    expect(await run()).toMatchObject({ code: 1, status: 'failed' });
    expect(await json('evidence/assets.json')).toHaveProperty('productRevision');
    expect(await json('evidence/control-audit.json')).not.toHaveLength(0);
    const record = await json('state/run.json');
    expect(record.status).toBe('failed');
    expect(JSON.stringify(record.timeline)).toContain('injected write failure');
  });
});

describe('root final report provenance', () => {
  const assistant = (finish: string, text: string, extra = {}) => ({ ...msg('root'), info: { ...msg('root').info, finish, ...extra }, parts: [{ type: 'text', text }] });
  it.each<[string, string, string, string, Record<string, unknown>?]>([
    ['stop', 'unsolved', 'complete', 'stop'], ['stop', '  ', 'incomplete', 'missing_text'],
    ['other', 'text', 'unknown', 'unknown_finish'], ['stop', 'partial', 'unknown', 'not_completed', { time: { created: 2 } }],
    ['tool-calls', 'partial', 'incomplete', 'tool_calls'],
  ])('records %s report with text %s', async (finish, text, completeness, reason, extra = {}) => {
    rootSequence = [[user('root'), assistant(finish, text, extra)]];
    const waiting = reason === 'not_completed' || reason === 'tool_calls';
    const result = await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', deadlineMs: waiting ? 20 : 10000 });
    expect(result.status).toBe(waiting ? 'deadline_exceeded' : 'completed');
    const record = await json('state/run.json');
    expect(record.rootResult).toMatchObject({ userMessageID: 'user-root', assistantMessageID: 'msg-root', finish, completeness, reason });
    const report = await readFile(join(dir, 'runs/run/progress.md'), 'utf8');
    expect(report).toContain(`Report completeness: **${completeness}**`);
    expect(report).toContain('evidence/messages-root.json');
    expect(report).not.toContain('partial');
  });
  it.each(['new-user', 'wrong-parent', 'tie', 'missing-id', 'missing-created', 'historical'])('does not settle uncertain %s provenance', async fault => {
    const latest = assistant('stop', 'new', fault === 'historical' ? { id: 'new', time: { created: 4 } } : fault === 'wrong-parent' ? { parentID: 'other' } : fault === 'missing-id' ? { id: undefined } : fault === 'missing-created' ? { time: { completed: 3 } } : {});
    rootSequence = [[user('root'), ...(fault === 'historical' ? [assistant('stop', 'old')] : []), latest,
      ...(fault === 'new-user' ? [{ info: { id: 'new-user', role: 'user', time: { created: 5 } } }] : []),
      ...(fault === 'tie' ? [assistant('stop', 'tie', { id: 'tie' })] : [])]];
    expect((await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', deadlineMs: 20 })).status).toBe('deadline_exceeded');
    expect((await json('state/run.json')).rootResult.completeness).toBe('unknown');
  });
  it('restarts idle confirmation when source changes and freezes before cleanup', async () => {
    const first = assistant('stop', 'first');
    const second = assistant('stop', 'second', { id: 'second', time: { created: 4, completed: 5 } });
    rootSequence = [[first, user('root')], [first, user('root')], [second, user('root'), first], [second, user('root'), first], [first, second, user('root')], [first, second, user('root')],
      [user('root'), assistant('stop', '', { id: 'second', time: { created: 4, completed: 5 }, error: { name: 'MessageAbortedError' } })]];
    expect((await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run' })).status).toBe('completed');
    // Three rounds each read usage then idle; only the seventh read is the post-stop export.
    expect(reads).toBe(7);
    expect((await json('evidence/messages-root.json'))).toMatchObject([
      { info: { id: 'user-root', role: 'user' } },
      { info: { id: 'second', error: { name: 'MessageAbortedError' } }, parts: [{ type: 'text', text: '' }] }
    ]);
    expect((await json('state/run.json')).rootResult).toMatchObject({ assistantMessageID: 'second', completeness: 'complete', textChars: 6, hasError: false, exportedSourceMatches: false });
  });
  it('accepts uniquely parent-linked messages created within the same millisecond', async () => {
    rootSequence = [[user('root'), assistant('stop', 'unsolved', { time: { created: 1, completed: 3 } })]];
    expect((await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', deadlineMs: 1500 })).status).toBe('completed');
    expect((await json('state/run.json')).rootResult.completeness).toBe('complete');
  });
  it('preserves a real APIError as failure even without completed metadata', async () => {
    rootSequence = [[user('root'), assistant('stop', '', { time: { created: 2 }, error: { name: 'APIError' } })]];
    expect((await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', deadlineMs: 20 })).status).toBe('failed');
    expect((await json('state/run.json')).rootResult).toMatchObject({ hasError: true, completeness: 'incomplete', reason: 'error' });
  });
  it('marks unavailable exported root evidence unknown without inventing a path', async () => {
    fake.failWrite = '/messages-root.json';
    rootSequence = [[user('root'), assistant('stop', 'unsolved')]];
    expect((await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run' })).status).toBe('failed');
    expect((await json('state/run.json')).rootResult).toMatchObject({ completeness: 'unknown', reason: 'export_unavailable', evidence: null });
  });

  it('does not invent a pre-stop snapshot when budget cleanup already began', async () => {
    const path = join(dir, 'profile.json');
    const profile = JSON.parse(await readFile(path, 'utf8')); profile.budget.maxObservableTokens = 1;
    await writeFile(path, JSON.stringify(profile));
    rootSequence = [[user('root'), assistant('stop', 'cleanup text')]];
    expect((await launch({ allowHostJobs: true, profile: path, runsRoot: join(dir, 'runs'), runId: 'run' })).status).toBe('budget_exceeded');
    expect((await json('state/run.json')).rootResult).toMatchObject({ completeness: 'unknown', reason: 'snapshot_unavailable' });
  });

  it('does not hide a historical real abort behind a later normal report', async () => {
    rootSequence = [[user('root'), assistant('stop', 'old', { id: 'old', time: { created: 1, completed: 2 }, error: { name: 'MessageAbortedError' } }), assistant('stop', 'unsolved')]];
    expect((await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run' })).status).toBe('failed');
    expect((await json('state/run.json')).rootResult.completeness).toBe('complete');
  });

});

describe('root length continuation', () => {
  const turn = (id: string, finish: string, text: string, created: number) => ({ ...msg('root'), info: { ...msg('root').info, id, finish, time: { created, completed: created + 1 } }, parts: [{ type: 'text', text }] });
  /** stages[n] is the assistant list Root shows after n continuation prompts; every poll is one messages read. */
  async function scripted(stages: Array<Array<[string, string, string]>>, extra: { deadlineMs?: number; slowMs?: number } = {}) {
    let stage = 0;
    const prompts: string[] = [];
    client.session.promptAsync = (async (input: { parts: Array<{ text: string }> }) => { if (input.parts[0]!.text === ROOT_CONTINUATION_MESSAGE) { prompts.push(input.parts[0]!.text); stage++; } return {}; }) as never;
    client.session.messages = (async ({ sessionID }: { sessionID: string }) => {
      if (extra.slowMs) await new Promise(r => setTimeout(r, extra.slowMs));
      if (sessionID !== 'root') return { data: [] };
      return { data: [user('root'), ...stages[Math.min(stage, stages.length - 1)]!.map(([id, finish, text], i) => turn(id, finish, text, 2 + i * 2))] };
    }) as never;
    const result = await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', deadlineMs: extra.deadlineMs });
    return { result, prompts };
  }
  const L = (id: string): [string, string, string] => [id, 'length', ''];
  it('recovers after one continuation', async () => {
    const { result, prompts } = await scripted([[L('a1')], [L('a1'), ['a2', 'stop', 'final report']]]);
    expect(result.status).toBe('completed');
    expect(prompts).toHaveLength(1);
    const record = await json('state/run.json');
    expect(record.rootContinuations).toBe(1);
    expect(record.rootResult).toMatchObject({ assistantMessageID: 'a2', completeness: 'complete', reason: 'stop' });
    const events = (await readFile(join(dir, 'runs/run/progress.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l)).filter(e => e.op === 'root.continuation');
    expect(events).toHaveLength(1);
    expect(events[0].facts).toMatchObject({ sequence: 1, assistantMessageID: 'a1' });
  });
  it('settles as incomplete after two consecutive continuations still end in length', async () => {
    const { result, prompts } = await scripted([[L('a1')], [L('a1'), L('a2')], [L('a1'), L('a2'), L('a3')]]);
    expect(result.status).toBe('completed');
    expect(prompts).toHaveLength(2);
    const record = await json('state/run.json');
    expect(record.rootContinuations).toBe(2);
    expect(record.rootResult).toMatchObject({ completeness: 'incomplete', reason: 'length', finish: 'length' });
  });
  it('resets the consecutive count after a tool-calls turn', async () => {
    const T: [string, string, string] = ['a3', 'tool-calls', ''];
    const { result, prompts } = await scripted([[L('a1')], [L('a1'), L('a2')], [L('a1'), L('a2'), T, L('a4')], [L('a1'), L('a2'), T, L('a4'), ['a5', 'stop', 'done']]]);
    expect(result.status).toBe('completed');
    expect(prompts).toHaveLength(3);
    const record = await json('state/run.json');
    expect(record.rootContinuations).toBe(3);
    expect(record.rootResult).toMatchObject({ completeness: 'complete', reason: 'stop' });
  });
  it('does not continue when budget is already exhausted', async () => {
    const path = join(dir, 'profile.json');
    const profile = JSON.parse(await readFile(path, 'utf8')); profile.budget.maxObservableTokens = 1;
    await writeFile(path, JSON.stringify(profile));
    const { result, prompts } = await scripted([[L('a1')]]);
    expect(result.status).toBe('budget_exceeded');
    expect(prompts).toHaveLength(0);
    expect((await json('state/run.json')).rootContinuations).toBe(0);
  });
  it('does not continue when the deadline passes while observing', async () => {
    const { result, prompts } = await scripted([[L('a1')]], { deadlineMs: 30, slowMs: 80 });
    expect(result.status).toBe('deadline_exceeded');
    expect(prompts).toHaveLength(0);
  });
  it('neither continues nor settles while a dispatch is outstanding', async () => {
    mode = 'pending';
    rootSequence = [[user('root'), turn('a1', 'length', '', 2)]];
    const prompts: unknown[] = [];
    client.session.promptAsync = (async (input: { parts: Array<{ text: string }> }) => { if (input.parts[0]!.text === ROOT_CONTINUATION_MESSAGE) prompts.push(input); return {}; }) as never;
    expect((await run(false, 300)).status).toBe('deadline_exceeded');
    expect(prompts).toHaveLength(0);
    expect((await json('state/run.json')).rootContinuations).toBe(0);
  });
});

describe('R2 learning input failures remain separate from solve lifecycle',()=>{
 it('keeps solving after eager capture throws, preserves trusted solved, and reports pending learning',async()=>{
  const completion={intent:'trusted-result',challenge:'offline',state:'confirmed',solved:true,businessOutcome:'accepted'};
  vi.spyOn(ControlService.prototype,'completionSnapshot').mockReturnValue([completion] as never);
  const capture=vi.spyOn(ControlService.prototype,'learningInputs').mockRejectedValue(new Error('input capture DB failure'));
  let statuses=0;const original=client.session.status;
  client.session.status=async()=>{statuses++;if(statuses===1)return {data:{root:{type:'busy'},child:{type:'busy'}}};return original();};
  expect(await run()).toMatchObject({code:0,status:'completed'});expect(statuses).toBeGreaterThanOrEqual(3);
  expect(capture.mock.calls.map(c=>c[0])).toEqual([true,undefined]);
  const state=await json('state/run.json');expect(state).toMatchObject({status:'completed',stopReason:'completed',learning:{status:'pending'}});
  expect(state.learning.inputErrors.map((e:any)=>e.phase)).toEqual(['settled_input','final_input']);
  expect(await json('evidence/completion-results.json')).toEqual([completion]);
  const audit=await json('evidence/control-audit.json');expect(audit.filter((r:any)=>r.op==='stop_marked').map((r:any)=>r.detail.reason)).toEqual(['completed']);
  expect(await json('evidence/learning.json')).toMatchObject({status:'pending',input_capture:{status:'pending'}});
 });
 it.each(['episode-inputs.json','learning.json'])('does not fail a completed solve if learning sidecar %s cannot be saved',async file=>{
  fake.failWrite='/'+file;expect(await run()).toMatchObject({code:0,status:'completed'});
  const state=await json('state/run.json');expect(state.status).toBe('completed');expect(state.stopReason).toBe('completed');
  expect(state.learning.status).toBe('pending');expect(state.learning.inputErrors.some((e:any)=>e.phase==='evidence:'+file)).toBe(true);
  expect(JSON.stringify(state.timeline)).toContain('learning_input_error');
 });
});

it('R2: final input persistence failure alone leaves the completed solve unchanged',async()=>{
 vi.spyOn(ControlService.prototype,'learningInputs').mockRejectedValue(new Error('final draft persistence failure'));
 expect(await run()).toMatchObject({code:0,status:'completed'});
 const state=await json('state/run.json');expect(state).toMatchObject({status:'completed',stopReason:'completed',learning:{status:'pending'}});
 expect(state.learning.inputErrors.map((e:any)=>e.phase)).toEqual(['final_input']);
 expect(await json('evidence/learning.json')).toMatchObject({status:'pending',input_capture:{status:'pending'}});
});

describe('runtime agent options', () => {
  const setRuntimeAgent = async (agent?: unknown) => {
    const path = join(dir, 'opencode.json'), value = JSON.parse(await readFile(path, 'utf8'));
    if (agent !== undefined) value.agent = agent;
    await writeFile(path, JSON.stringify(value));
  };
  const productAgents = async () => JSON.parse(await readFile(join(process.cwd(), 'product/opencode/opencode.json'), 'utf8')).agent;
  const thinking = { type: 'disabled' };
  it('merges options over same-name product agent and leaves other agents unchanged', async () => {
    await setRuntimeAgent({ 'domain-solver': { options: { thinking } }, recon: { options: { reasoningEffort: 'low' } } });
    expect(await run()).toMatchObject({ code: 0, status: 'completed' });
    const base = await productAgents();
    const agent = (config as unknown as { agent: Record<string, Record<string, unknown>> }).agent;
    expect(agent['domain-solver']).toEqual({ ...base['domain-solver'], options: { ...base['domain-solver']?.options, thinking } });
    expect(agent.recon).toEqual({ ...base.recon, options: { ...base.recon?.options, reasoningEffort: 'low' } });
    expect(agent.build).toEqual(base.build);
    const record = await checkEvidence();
    expect(record.agentOptions).toEqual({ 'domain-solver': { thinking }, recon: { reasoningEffort: 'low' } });
  });
  it('lets runtime options override same-key product options', async () => {
    const product = join(dir, 'product');
    await mkdir(join(product, 'opencode', 'agents'), { recursive: true });
    await writeFile(join(product, 'opencode', 'agents', 'demo.md'), '---\ndescription: d\nmode: subagent\n---\nbody\n');
    await writeFile(join(product, 'opencode', 'opencode.json'), JSON.stringify({ agent: { demo: { description: 'kept', options: { a: 1, b: 2 } } } }));
    await setRuntimeAgent({ demo: { options: { b: 3, c: 4 } } });
    expect(await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', product })).toMatchObject({ code: 0 });
    expect((config as unknown as { agent: unknown }).agent).toEqual({ demo: { description: 'kept', options: { a: 1, b: 3, c: 4 } } });
  });
  it.each([
    ['prompt', { 'domain-solver': { prompt: 'x' } }],
    ['permission', { 'domain-solver': { options: {}, permission: { '*': 'allow' } } }],
    ['undeclared model', { 'domain-solver': { options: {}, model: 'a/b' } }],
    ['disable', { coordinator: { disable: true } }],
    ['unknown agent', { 'no-such-agent': { options: { a: 1 } } }]
  ])('blocks %s before OpenCode starts', async (_name, agent) => {
    await setRuntimeAgent(agent);
    await expect(run()).rejects.toThrow(/blocked_configuration/);
    expect(fake.start).not.toHaveBeenCalled();
  });
  it('without runtime agent leaves the product agent config unchanged and records no options', async () => {
    expect(await run()).toMatchObject({ code: 0 });
    expect((config as unknown as { agent: unknown }).agent).toEqual((await productAgents()));
    const record = await checkEvidence();
    expect(record.agentOptions).toEqual({});
    expect(record.configuredAgentModels).toEqual({});
  });
});
