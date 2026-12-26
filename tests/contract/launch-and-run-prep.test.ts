import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, cp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StartManagedPiOptions } from '@ctf/pi-bridge';
import { controlEndpoint, controlRpc, fakeManagedPi, piConfigDocument } from './helpers/pi-launch-fixture.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

const fake = vi.hoisted(() => ({ start: vi.fn(), failWrite: '' }));
vi.mock('@ctf/pi-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedPi: fake.start }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
    if (fake.failWrite && String(args[0]).endsWith(fake.failWrite)) throw new Error('injected write failure');
    return fs.writeFile(...args);
  } };
});
const learningWiring = vi.hoisted(() => ({ calls: [] as any[], reports: [] as any[] }));
vi.mock('../../apps/launcher/src/episode-learning.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../apps/launcher/src/episode-learning.js')>();
  return { ...actual, learnEpisodes: async (options: Parameters<typeof actual.learnEpisodes>[0]) => {
    learningWiring.calls.push(options);
    if (options.budget && options.episodes.length) {
      const report = { status: 'completed', reason: null, requests: 2, usage: { availability: 'reported', input: 1, output: 1, reasoning: 0, lowerBound: false },
        episodes: options.episodes.map(e => ({ id: e.episode_id, version: e.version, status: 'completed' })), thinkingLevel: 'off' };
      learningWiring.reports.push(report);
      return report;
    }
    return actual.learnEpisodes(options);
  } };
});
import { launch, parseLaunchArgs, ROOT_CONTINUATION_MESSAGE } from '../../apps/launcher/src/launch.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); fake.start.mockReset(); fake.failWrite = ''; delete process.env.LAUNCH_EVIDENCE_TEST_KEY; delete process.env.RUN_PREP_TEST_KEY; delete process.env.SYNTH_PROVIDER_KEY; } });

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
let engine: StartManagedPiOptions;
let client: ReturnType<typeof makeClient>;
let close: ReturnType<typeof vi.fn>;
const error = (text: string) => new Error(`${text}: ${SECRET}`);
function makeClient() {
  return { track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) }, session: {
    create: async () => ({ data: { id: 'root' } }),
    promptAsync: async () => ({}),
    get: async ({ sessionID }: { sessionID: string }) => {
      if (sessionID === 'child' && ++childGets > 1 && mode === 'export') throw error('child export failed');
      return { data: { id: sessionID, parentID: sessionID === 'root' ? undefined : 'root', agent: 'domain-solver', title: sessionID } };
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
async function launchSetup() {
  dir = realpathSync(temp.tempDir('launch-evidence-'));
  rootSequence = undefined; mode = ''; reads = 0; childGets = 0; fake.failWrite = '';
  process.env.LAUNCH_EVIDENCE_TEST_KEY = SECRET;
  await writeFile(join(dir, 'pi.json'), JSON.stringify(piConfigDocument('LAUNCH_EVIDENCE_TEST_KEY')));
  await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'offline', statement: 'fixture' }] }));
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 'test', pi: { configPath: 'pi.json' }, challenges: 'challenges.json', reference: { enabled: false },
    budget: { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 1, maxObservableTokens: 10000 }, os: { platform: 'macos' } }));
  client = makeClient(); close = vi.fn(async () => { if (mode === 'close') throw error('close failed'); });
  fake.start.mockImplementation(async (options: StartManagedPiOptions) => { engine = options; return fakeManagedPi(client, { close }); });
}
async function run(failInStart = false, deadlineMs?: number) {
  const childRole = 'domain-solver';
  return launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', deadlineMs, onStarted: async ({ rootId }) => {
    const opts = controlEndpoint(engine);
    await controlRpc(opts, rootId, 'model.call', { agent: 'coordinator', provider: 'fake', model: 'model', messageID: 'u1',
      requestMessageIDs: ['u1'], contextDeliveries: [], requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 1000 });
    await controlRpc(opts, rootId, 'tool.execute', { tool: 'challenge.assign', args: { role: childRole, challenge: 'offline' } });
    await controlRpc(opts, rootId, 'tool.before', { tool: 'task', callID: 'dispatch', args: { subagent_type: childRole } });
    if (mode !== 'pending') {
      await controlRpc(opts, 'child', 'chat.message', { agent: childRole, messageID: 'user-child', parts: [{ type: 'text', text: 'dispatch' }] });
      await controlRpc(opts, 'child', 'context.prepare', { placement: 'chat.message', messageID: 'user-child' });
      await controlRpc(opts, rootId, 'tool.after', { tool: 'task', callID: 'dispatch', output: 'native terminal', metadata: { parentSessionId: rootId, sessionId: 'child' } });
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
  beforeEach(launchSetup);
  it('wires optional profile HTTP limits through launch into the written ledger', async () => {
    const path = join(dir, 'profile.json'), profile = JSON.parse(await readFile(path, 'utf8'));
    profile.budget.httpRatePerSecond = 0.5; profile.budget.httpBurst = 3; profile.budget.maxHttpHops = 7;
    await writeFile(path, JSON.stringify(profile));
    expect(await run()).toMatchObject({ code: 0, status: 'completed' });
    expect((await json('evidence/http-ledger.json')).limits).toEqual({ perSecond: 0.5, burst: 3, maxHopsPerRun: 7 });
  });
  it('runs the ControlService from the engine directory: a Skill path relative to it is admitted', async () => {
    // launch 把產品資產複製到 engine/config/pi；只有 workdir 是 engine/ 時，這個相對路徑才解析得到 Skill 根目錄。
    const skill = (await readdir(join(REPO, 'product', 'skills'))).sort()[0]!;
    let admitted: unknown;
    await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', onStarted: async ({ rootId }) => {
      admitted = await controlRpc(controlEndpoint(engine), rootId, 'tool.before', { tool: 'read', callID: 'r1', args: { filePath: `config/pi/skills/${skill}/SKILL.md` } });
    } });
    expect(admitted).toEqual({ allowed: true });
  });
  it('keeps normal success and complete reported usage', async () => {
    expect(await run()).toMatchObject({ code: 0, status: 'completed' });
    const record = await checkEvidence();
    expect(record.usageTotal).toMatchObject({ availability: 'reported', input_tokens: 800, output_tokens: 300, reasoning_tokens: 100, lowerBound: false });
    expect(record.piVersion).toBe('fake-sdk-1');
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

describe('resources are released when launch throws after the engine started', () => {
  beforeEach(launchSetup);
  const failStartup = () => vi.spyOn(ControlService.prototype, 'callbackSnapshot').mockImplementation(() => { throw error('startup sync failed'); });

  it('closes the engine and the experience store once and rejects with the original error', async () => {
    const experienceClose = vi.spyOn(ExperienceStore.prototype, 'close');
    failStartup();
    await expect(run()).rejects.toThrow(/^startup sync failed/);
    expect(close).toHaveBeenCalledTimes(1);
    expect(experienceClose).toHaveBeenCalledTimes(1);
  });
  it('still releases when the run loop and stopAll both fail', async () => {
    const experienceClose = vi.spyOn(ExperienceStore.prototype, 'close');
    const released = vi.spyOn(ControlService.prototype, 'releaseToolContainers');
    client.session.promptAsync = async () => { throw error('prompt failed'); };
    vi.spyOn(ControlService.prototype, 'stopAll').mockRejectedValue(error('stop failed'));
    await expect(run()).rejects.toThrow(/^stop failed/);
    expect(released).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(experienceClose).toHaveBeenCalledTimes(1);
  });
  it('keeps both errors when closing the engine fails too', async () => {
    const experienceClose = vi.spyOn(ExperienceStore.prototype, 'close');
    failStartup(); mode = 'close';
    const thrown = await run().then(() => undefined, (cause: unknown) => cause);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors.map(String)).toEqual([expect.stringContaining('startup sync failed'), expect.stringContaining('close failed')]);
    expect(experienceClose).toHaveBeenCalledTimes(1);
  });
  it('closes each exactly once on a normal run', async () => {
    const experienceClose = vi.spyOn(ExperienceStore.prototype, 'close');
    expect(await run()).toMatchObject({ code: 0, status: 'completed' });
    expect(close).toHaveBeenCalledTimes(1);
    expect(experienceClose).toHaveBeenCalledTimes(1);
  });
});

describe('root final report provenance', () => {
  beforeEach(launchSetup);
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
    // Three rounds each read usage then idle; V21 adds one usage read (checkBudget) right before the round decision; only the eighth read is the post-stop export.
    expect(reads).toBe(8);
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
  beforeEach(launchSetup);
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
 beforeEach(launchSetup);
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
 await launchSetup();
 vi.spyOn(ControlService.prototype,'learningInputs').mockRejectedValue(new Error('final draft persistence failure'));
 expect(await run()).toMatchObject({code:0,status:'completed'});
 const state=await json('state/run.json');expect(state).toMatchObject({status:'completed',stopReason:'completed',learning:{status:'pending'}});
 expect(state.learning.inputErrors.map((e:any)=>e.phase)).toEqual(['final_input']);
 expect(await json('evidence/learning.json')).toMatchObject({status:'pending',input_capture:{status:'pending'}});
});

describe('N2 launch -> learning wiring', () => {
  beforeEach(launchSetup);
  beforeEach(() => { learningWiring.calls.length = 0; learningWiring.reports.length = 0; });
  afterEach(() => { learningWiring.calls.length = 0; learningWiring.reports.length = 0; });
  it('learnEpisodes receives the external Pi config (not the solve timeouts) and evidence/learning.json records thinkingLevel', async () => {
    const profilePath = join(dir, 'profile.json'), profile = JSON.parse(await readFile(profilePath, 'utf8'));
    profile.learning = { enabled: true, maxObservableTokens: 40000, wallClockMs: 120000 };
    profile.budget = { ...profile.budget, modelRequestTimeoutMs: 12345, modelStreamIdleTimeoutMs: 9999, maxProviderRetries: 0, maxChildReliabilityStops: 2 };
    await writeFile(profilePath, JSON.stringify(profile));
    const piPath = join(dir, 'pi.json'), piDocument = JSON.parse(await readFile(piPath, 'utf8'));
    piDocument.agents = { 'domain-solver': { samplingParams: { temperature: 0.1 } } };
    piDocument.providers.fake.timeouts = { requestMs: 60000, headerMs: 30000, streamIdleMs: 20000 };
    await writeFile(piPath, JSON.stringify(piDocument));
    const opts = () => controlEndpoint(engine);
    const result = await launch({ allowHostJobs: true, profile: profilePath, runsRoot: join(dir, 'runs'), runId: 'run', deadlineMs: 10000,
      onStarted: async ({ rootId }) => {
        await controlRpc(opts(), rootId, 'model.call', { agent: 'coordinator', provider: 'fake', model: 'model', messageID: 'u1',
          requestMessageIDs: ['u1'], contextDeliveries: [], requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 1000 });
        await controlRpc(opts(), rootId, 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'offline' } });
        await controlRpc(opts(), rootId, 'tool.before', { tool: 'task', callID: 'dispatch', args: { subagent_type: 'domain-solver' } });
        await controlRpc(opts(), 'child', 'chat.message', { agent: 'domain-solver', messageID: 'user-child', parts: [{ type: 'text', text: 'dispatch' }] });
        await controlRpc(opts(), rootId, 'tool.after', { tool: 'task', callID: 'dispatch', output: 'native terminal', metadata: { parentSessionId: rootId, sessionId: 'child' } });
      } });
    expect(result).toMatchObject({ code: 0, status: 'completed' });
    expect(learningWiring.calls).toHaveLength(1);
    const call = learningWiring.calls[0]!;
    // The solve engine config applies the release-profile model limits; learning keeps the external provider timeouts.
    expect(engine.config.providers.fake!.timeouts).toEqual({ requestMs: 12345, headerMs: 30000, streamIdleMs: 9999 });
    expect(call.config.providers.fake!.timeouts).toEqual({ requestMs: 60000, headerMs: 30000, streamIdleMs: 20000 });
    expect(call.config.model).toBe('fake/model');
    expect(call.config.agents).toEqual({ 'domain-solver': { samplingParams: { temperature: 0.1 } } });
    expect(call.budget).toMatchObject({ maxObservableTokens: 40000, wallClockMs: 120000 });
    expect(call.episodes.length).toBeGreaterThan(0);
    expect(await json('evidence/learning.json')).toMatchObject({ status: 'completed', thinkingLevel: 'off', input_capture: { status: 'completed' } });
    expect((await json('state/run.json')).learning).toMatchObject({ status: 'completed' });
  });
});

describe('runtime agent options', () => {
  beforeEach(launchSetup);
  const setRuntimeAgents = async (agents: unknown, models?: Record<string, unknown>) => {
    const path = join(dir, 'pi.json'), value = JSON.parse(await readFile(path, 'utf8'));
    if (agents !== undefined) value.agents = agents;
    if (models) value.providers.fake.models = models;
    await writeFile(path, JSON.stringify(value));
  };
  const productRoles = async () => JSON.parse(await readFile(join(process.cwd(), 'product/pi/pi.json'), 'utf8')).roles as Record<string, { disabled?: boolean; allowedTools: string[] }>;
  const enabled = (roles: Awaited<ReturnType<typeof productRoles>>) => Object.keys(roles).filter(name => !roles[name]!.disabled).sort();
  it('hands role settings to the engine for enabled roles only and leaves the product roles unchanged', async () => {
    await setRuntimeAgents({ 'domain-solver': { samplingParams: { temperature: 0.1 } }, recon: { samplingParams: { top_p: 0.5 } } });
    expect(await run()).toMatchObject({ code: 0, status: 'completed' });
    const base = await productRoles();
    expect(engine.config.agents).toEqual({ 'domain-solver': { samplingParams: { temperature: 0.1 } } });
    expect(Object.keys(engine.roles).sort()).toEqual(enabled(base));
    for (const [name, role] of Object.entries(engine.roles)) expect(role.allowedTools).toEqual(base[name]!.allowedTools);
    const record = await checkEvidence();
    expect(record.agentOptions).toEqual({ 'domain-solver': { temperature: 0.1 }, recon: { top_p: 0.5 } });
  });
  it('lets a role model override the default model and records the effective thinking levels', async () => {
    await setRuntimeAgents({ 'domain-solver': { model: 'fake/other#high' } }, { model: {}, other: { reasoning: true } });
    expect(await run()).toMatchObject({ code: 0, status: 'completed' });
    expect(engine.config.agents).toEqual({ 'domain-solver': { model: 'fake/other#high' } });
    const record = await json('state/run.json');
    expect(record.model).toBe('fake/model');
    expect(record.configuredAgentModels).toEqual({ 'domain-solver': 'fake/other#high' });
    expect(record.thinkingLevels).toMatchObject({ coordinator: 'off', 'domain-solver': 'high' });
    expect(Object.keys(record.thinkingLevels).sort()).toEqual(enabled(await productRoles()));
  });
  it.each([
    ['request', 'roles.coordinator', { roles: { coordinator: { allowedTools: [], request: { body: { a: 1 } } } } }, /unsupported key request/],
    ['model', 'runtime field', { roles: { coordinator: { allowedTools: [] } }, model: 'fake/model' }, /runtime field model/],
  ])('refuses a product that carries %s (%s)', async (_name, _where, extra, pattern) => {
    const product = join(dir, 'product');
    await mkdir(join(product, 'pi', 'agents'), { recursive: true });
    await writeFile(join(product, 'pi', 'agents', 'coordinator.md'), '---\ndescription: d\nmode: primary\n---\nbody\n');
    await writeFile(join(product, 'pi', 'pi.json'), JSON.stringify({ compaction: { reserveRatio: 0.25, keepRecentTokens: 15000 }, toolOutput: { maxLines: 2000, maxBytes: 262144 }, ...extra }));
    await expect(launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', product })).rejects.toThrow(pattern);
    expect(fake.start).not.toHaveBeenCalled();
  });
  it.each([
    ['prompt', { 'domain-solver': { prompt: 'x' } }],
    ['permission', { 'domain-solver': { permission: { '*': 'allow' } } }],
    ['undeclared model', { 'domain-solver': { model: 'a/b' } }],
    ['disable', { coordinator: { disable: true } }],
    ['unknown agent', { 'no-such-agent': { samplingParams: { temperature: 1 } } }]
  ])('blocks %s before the engine starts', async (_name, agents) => {
    await setRuntimeAgents(agents);
    await expect(run()).rejects.toThrow(/blocked_configuration/);
    expect(fake.start).not.toHaveBeenCalled();
  });
  it('without runtime agents passes the product roles unchanged and records no options', async () => {
    expect(await run()).toMatchObject({ code: 0 });
    const base = await productRoles();
    expect(engine.config.agents).toEqual({});
    expect(Object.keys(engine.roles).sort()).toEqual(enabled(base));
    for (const [name, role] of Object.entries(engine.roles)) expect(role.allowedTools).toEqual(base[name]!.allowedTools);
    const record = await checkEvidence();
    expect(record.agentOptions).toEqual({});
    expect(record.configuredAgentModels).toEqual({});
  });
});

// Run preparation (run-prep): synthetic fixtures and loopback listeners only.
const TEST_SECRET = 'test-provider-credential-0123456789';
let prepRoot: string;
let prepCounter = 0;
async function prepSetup() {
  prepRoot = realpathSync(temp.tempDir('run-prep-'));
  prepCounter = 0;
  process.env.RUN_PREP_TEST_KEY = TEST_SECRET;
  await writeFile(join(prepRoot, 'pi.json'), JSON.stringify(piConfigDocument('RUN_PREP_TEST_KEY')));
}

/** Writes a profile (optionally with a challenge list) in a fresh directory and returns launch() against it. */
async function attempt(list: unknown, files: Record<string, string | Buffer> = {}, profileExtra: Record<string, unknown> = { challenges: 'challenges.json' }) {
  const dir = join(prepRoot, `case${prepCounter++}`);
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) { await mkdir(join(dir, name, '..'), { recursive: true }); await writeFile(join(dir, name), content); }
  if (list !== undefined) await writeFile(join(dir, 'challenges.json'), typeof list === 'string' ? list : JSON.stringify(list));
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 'test', pi: { configPath: '../pi.json' }, reference: { enabled: false },
    budget: { wallClockMs: 1000, maxSteps: 1, maxToolJobs: 1, maxObservableTokens: 1000 }, os: { platform: 'macos' }, ...profileExtra }));
  const runsRoot = join(dir, 'runs');
  const result = await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot, runId: 'r1', deadlineMs: 1000 }).then(() => undefined, e => e as Error);
  return { dir, runDir: join(runsRoot, 'r1'), error: result };
}

async function expectBlocked(list: unknown, files: Record<string, string | Buffer> = {}, pattern: RegExp = /./, profileExtra?: Record<string, unknown>) {
  const r = await attempt(list, files, profileExtra);
  expect(r.error?.message).toMatch(/^blocked_configuration: /);
  expect(r.error?.message).toMatch(pattern);
  expect(fake.start).not.toHaveBeenCalled();
  // The engine never started: its working directory is untouched and the reason is on record.
  expect(await readdir(join(r.runDir, 'engine'))).toEqual([]);
  expect(JSON.parse(await readFile(join(r.runDir, 'evidence', 'run-prep-rejection.json'), 'utf8')).reason).toMatch(pattern);
  expect(await readdir(join(r.runDir, 'workspace'))).toEqual([]);
  return r;
}

const free = () => new Promise<number>(res => { const s = createNetServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });

describe('run preparation (behaviour 1: rejections)', () => {
  beforeEach(prepSetup);
  it('rejects missing challenges field, missing file and empty list', async () => {
    await expectBlocked(undefined, {}, /no challenges field/, {});
    await expectBlocked(undefined, {}, /does not exist/, { challenges: 'nope.json' });
    await expectBlocked({ challenges: [] }, {}, /empty/);
  });
  it('rejects unknown fields, bad or duplicate ids and inputless challenges', async () => {
    await expectBlocked({ challenges: [{ id: 'a', statement: 'x y', scope: 'z' }] }, {}, /unknown fields/);
    await expectBlocked({ challenges: [{ id: '../x', statement: 'x y' }] }, {}, /invalid challenge id/);
    await expectBlocked({ challenges: [{ id: 'a', statement: 'x y' }, { id: 'a', statement: 'x y' }] }, {}, /duplicate challenge id/);
    await expectBlocked({ challenges: [{ id: 'a', title: 'only a title' }] }, {}, /at least one of/);
  });
  it('rejects missing paths, directory and symbolic-link materials', async () => {
    await expectBlocked({ challenges: [{ id: 'a', materials: ['missing.bin'] }] }, {}, /does not exist/);
    await expectBlocked({ challenges: [{ id: 'a', statementFile: 'missing.md' }] }, {}, /does not exist/);
    await expectBlocked({ challenges: [{ id: 'a', materials: ['dir'] }] }, { 'dir/f': 'x' }, /regular file/);
    const dir = join(prepRoot, `case${prepCounter}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'real.bin'), 'x');
    await symlink(join(dir, 'real.bin'), join(dir, 'link.bin'));
    await expectBlocked({ challenges: [{ id: 'a', materials: ['link.bin'] }] }, {}, /symbolic link/);
  });
  it('rejects duplicate, reserved and dot-prefixed material names', async () => {
    await expectBlocked({ challenges: [{ id: 'a', materials: ['x/f.bin', 'y/f.bin'] }] }, { 'x/f.bin': '1', 'y/f.bin': '2' }, /duplicate or reserved/);
    await expectBlocked({ challenges: [{ id: 'a', materials: ['x/statement.md'] }] }, { 'x/statement.md': '1' }, /duplicate or reserved/);
    await expectBlocked({ challenges: [{ id: 'a', statement: 'has text', materials: ['x/Statement.MD'] }] }, { 'x/Statement.MD': '1' }, /duplicate or reserved/);
    await expectBlocked({ challenges: [{ id: 'a', materials: ['.hidden'] }] }, { '.hidden': '1' }, /must not start with/);
  });
  it('rejects materials and statements containing a control credential', async () => {
    await expectBlocked({ challenges: [{ id: 'a', materials: ['m.txt'] }] }, { 'm.txt': `key=${TEST_SECRET}` }, /control credential found in m\.txt/);
    await expectBlocked({ challenges: [{ id: 'a', statement: `use ${TEST_SECRET} to log in` }] }, {}, /control credential found in statement\.md/);
  });
  it('rejects a product asset containing a control credential before the engine starts', async () => {
    const dir = join(prepRoot, 'asset'), productDir = join(dir, 'product');
    await cp(join(REPO, 'product'), productDir, { recursive: true });
    await appendFile(join(productDir, 'AGENTS.md'), `\nkey=${TEST_SECRET}\n`);
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'a', statement: 'x y' }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 't', pi: { configPath: '../pi.json' }, challenges: 'challenges.json', reference: { enabled: false },
      budget: { wallClockMs: 1000, maxSteps: 1, maxToolJobs: 1, maxObservableTokens: 1000 }, os: { platform: 'macos' } }));
    await expect(launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), product: productDir, runsRoot: join(dir, 'runs'), runId: 'r1' }))
      .rejects.toThrow(/control credential found in product asset AGENTS\.md/);
    expect(fake.start).not.toHaveBeenCalled();
    await expect(stat(join(dir, 'runs', 'r1', 'engine', 'config', 'pi', 'AGENTS.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('rejects an unreachable target (closed local port) within the timeout and records it', async () => {
    const port = await free();
    const started = Date.now();
    const r = await expectBlocked({ reachabilityTimeoutMs: 1500, challenges: [{ id: 'a', target: { protocol: 'tcp', host: '127.0.0.1', port } }] }, {}, /unreachable.*a/);
    expect(Date.now() - started).toBeLessThan(5000);
    const evidence = JSON.parse(await readFile(join(r.runDir, 'evidence', 'challenges.json'), 'utf8'));
    expect(evidence.challenges[0].reachability).toMatchObject({ reachable: false, timeoutMs: 1500 });
  });
});

describe('statement fields', () => {
  beforeEach(prepSetup);
  it('rejects statement and statementFile together', async () => {
    await expectBlocked({ challenges: [{ id: 'a', statement: 'text', statementFile: 's.md' }] }, { 's.md': 'x' }, /mutually exclusive/);
  });
  it('rejects a missing or symbolic-link statementFile', async () => {
    await expectBlocked({ challenges: [{ id: 'a', statementFile: 'nope.md' }] }, {}, /statement file does not exist/);
    const dir = join(prepRoot, `case${prepCounter}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'real.md'), 'x');
    await symlink(join(dir, 'real.md'), join(dir, 'link.md'));
    await expectBlocked({ challenges: [{ id: 'a', statementFile: 'link.md' }] }, {}, /symbolic link/);
  });
  it('writes path-like statement text verbatim and copies statementFile byte for byte', async () => {
    const { prepareRun } = await import('../../apps/launcher/src/run-prep.js');
    const dir = join(prepRoot, 'statements');
    await mkdir(dir, { recursive: true });
    const bytes = Buffer.from([0x23, 0xff, 0x00, 0x0a, 0x7f]);
    await writeFile(join(dir, 'file.md'), bytes);
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [
      { id: 'url', statement: 'http://x/y' }, { id: 'path', statement: 'a/b.md' }, { id: 'file', statementFile: 'file.md' }] }));
    const workspace = join(dir, 'workspace'); const evidence = join(dir, 'evidence');
    await mkdir(workspace); await mkdir(evidence);
    await prepareRun({ challengesPath: join(dir, 'challenges.json'), workspace, evidence, secrets: [] });
    const read = (id: string) => readFile(join(workspace, id, 'materials', 'statement.md'));
    expect((await read('url')).toString()).toBe('http://x/y');
    expect((await read('path')).toString()).toBe('a/b.md');
    expect(await read('file')).toEqual(bytes);
  });
});

describe('run preparation (behaviours 2-6)', () => {
  beforeEach(prepSetup);
  it('rejects the whole run when one of several challenges is invalid and leaves no workspace', async () => {
    await expectBlocked({ challenges: [{ id: 'good', statement: 'a fine statement' }, { id: 'bad', materials: ['missing'] }] }, {}, /does not exist/);
  });
  describe('with a listening local server', () => {
    it('pins materials read-only with evidence and checks a listening target without sending bytes', async () => {
      let received = 0;
      const server = createNetServer(socket => { socket.on('data', d => { received += d.length; }); socket.on('error', () => {}); });
      await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
      temp.register(() => new Promise<void>(res => { server.close(() => res()); }));
      const port = (server.address() as { port: number }).port;
      const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
      // A successful launch() would start the engine, so the success path drives prepareRun, the function launch() calls.
      const { prepareRun } = await import('../../apps/launcher/src/run-prep.js');
      const dir = join(prepRoot, 'direct');
      await mkdir(join(dir, 'in'), { recursive: true });
      await writeFile(join(dir, 'in', 'blob.bin'), bytes);
      await writeFile(join(dir, 'in', 'note.md'), 'file statement');
      await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [
        { id: 'web', title: 'Web', statementFile: 'in/note.md', materials: ['in/blob.bin'], target: { protocol: 'http', url: `http://127.0.0.1:${port}/` } },
        { id: 'offline', statement: 'inline statement' }
      ] }));
      const workspace = join(dir, 'workspace'); const evidence = join(dir, 'evidence');
      await mkdir(workspace); await mkdir(evidence);
      await prepareRun({ challengesPath: join(dir, 'challenges.json'), workspace, evidence, secrets: [TEST_SECRET] });
      await new Promise(r => setTimeout(r, 100));
      expect(received).toBe(0); // behaviour 5: nothing was sent

      expect((await readdir(join(workspace, 'web', 'materials'))).sort()).toEqual(['blob.bin', 'statement.md']);
      expect(await readFile(join(workspace, 'web', 'materials', 'blob.bin'))).toEqual(bytes);
      expect(await readFile(join(workspace, 'web', 'materials', 'statement.md'), 'utf8')).toBe('file statement');
      expect(await readdir(join(workspace, 'offline', 'materials'))).toEqual(['statement.md']);
      expect(await readFile(join(workspace, 'offline', 'materials', 'statement.md'), 'utf8')).toBe('inline statement');
      for (const f of ['web/materials/blob.bin', 'web/materials/statement.md', 'offline/materials/statement.md']) {
        expect((await stat(join(workspace, f))).mode & 0o222).toBe(0);
      }
      const evidenceJson = JSON.parse(await readFile(join(evidence, 'challenges.json'), 'utf8'));
      const web = evidenceJson.challenges.find((c: { id: string }) => c.id === 'web');
      expect(web.materials.find((m: { name: string }) => m.name === 'blob.bin')).toMatchObject({
        source: join(dir, 'in', 'blob.bin'), sha256: createHash('sha256').update(bytes).digest('hex') });
      expect(web.reachability).toMatchObject({ reachable: true });
      expect(Date.parse(web.reachability.checkedAt)).not.toBeNaN();
      expect(JSON.stringify(evidenceJson)).not.toContain(TEST_SECRET);
    });
  });
  it('keeps pinned materials out of the engine working directory and keeps the existing working-directory checks', async () => {
    const dir = join(prepRoot, 'workdir');
    await mkdir(join(dir, 'runs', 'r1', 'engine'), { recursive: true });
    await writeFile(join(dir, 'runs', 'r1', 'engine', 'stray'), 'x');
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'a', statement: 'x y' }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 't', pi: { configPath: '../pi.json' }, challenges: 'challenges.json', reference: { enabled: false },
      budget: { wallClockMs: 1000, maxSteps: 1, maxToolJobs: 1, maxObservableTokens: 1000 }, os: { platform: 'macos' } }));
    await expect(launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'r1' })).rejects.toThrow(/engine working directory is not empty/);
  });
});

describe('release profile', () => {
  beforeEach(prepSetup);
  it('resolves challenges relative to the profile and the shipped example parses', async () => {
    const profile = await loadReleaseProfile(join(REPO, 'config', 'release-profile.volcano-coding.example.json'));
    expect(profile.challenges).toBe(join(REPO, 'config', 'challenges.example.json'));
    const { loadChallengeList } = await import('../../apps/launcher/src/challenges.js');
    expect((await loadChallengeList(profile.challenges!)).challenges.map(c => c.id)).toEqual(['offline-example']);
  });
});

// Launcher defaults (launcher-default).
it('launches with the custom Volcano plan model when no profile is supplied', async () => {
  const options = parseLaunchArgs([]);
  const profile = await loadReleaseProfile(options.profile!);
  const engineConfig = JSON.parse(await readFile(profile.pi.configPath, 'utf8'));
  expect(engineConfig.model).toBe('volcano-plan/deepseek-v4.1-flash#high');
  expect(engineConfig.providers['volcano-plan']).toMatchObject({ baseUrl: '$VOLCANO_PLAN_BASE_URL', apiKey: '$VOLCANO_PLAN_API_KEY' });
  // Post-run learning reads the same Pi config without role overrides (top-level model #high).
  expect(engineConfig.agents.coordinator).toEqual({ model: 'volcano-plan/deepseek-v4.1-flash#off' });
});

it('preserves an explicit profile and rejects incomplete arguments', () => {
  expect(parseLaunchArgs(['--profile', '/tmp/custom.json']).profile).toBe('/tmp/custom.json');
  expect(() => parseLaunchArgs(['--profile'])).toThrow(/invalid argument/);
});

describe('MVP-1 §2.2.7: eval-baseline profile & --experience-db isolation', () => {
  it('validates eval-baseline example profile and parses --experience-db CLI options', async () => {
    const profilePath = join(REPO, 'config', 'release-profile.eval-baseline.example.json');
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
    const dir = temp.tempDir('mvp1-exp-db-');
    const server = createHttpServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    await new Promise<void>(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
    temp.register(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }));
    const target = { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    process.env.SYNTH_PROVIDER_KEY = 'provider-secret-12345678901234567890';
    await writeFile(join(dir, 'pi.json'), JSON.stringify(piConfigDocument('SYNTH_PROVIDER_KEY')));
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'web', target: { protocol: 'http', url: target.origin } }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({
      profileId: 'mvp1-exp',
      pi: { configPath: 'pi.json' },
      challenges: 'challenges.json',
      reference: { enabled: false },
      budget: { wallClockMs: 10_000, maxSteps: 10, maxToolJobs: 2, maxObservableTokens: 10_000 },
      learning: { enabled: false, maxObservableTokens: 1000, wallClockMs: 5000 },
      os: { platform: 'macos' }
    }));

    fake.start.mockImplementation(async () => fakeManagedPi({
      track: () => undefined,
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
    }, { version: 'fake-1' }));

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

    // 4. inside repository rejected before the engine starts
    const beforeCalls = fake.start.mock.calls.length;
    await expect(launch({
      allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot, runId: 'r-bad', deadlineMs: 5000,
      experienceDb: join(REPO, 'runs-evil.sqlite')
    })).rejects.toThrow('experience database path must be outside the repository and product/');
    expect(fake.start).toHaveBeenCalledTimes(beforeCalls);
    expect(readFileSync(join(REPO, 'package.json'), 'utf8')).toContain('ctf-agent');
  });
});
