import {describe,expect,it,vi} from 'vitest';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer, type RequestListener} from 'node:http';
import {join} from 'node:path';
import {loadReleaseProfile} from '../../apps/cli/src/composition/releaseProfile.js';
import { type ControlService, type RunBudget } from '../../apps/launcher/src/control-service.js';
import {ProgressLedger, progressDigest} from '../../apps/launcher/src/progress-ledger.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createNativeFixture, holdingTarget } from './helpers/native-dispatch-fixture.js';
import { bindSession, createStubService, createToolCaller, dispatchTranscript, storeIn } from './helpers/bound-service.js';
import { internalsOf } from './helpers/control-service-internals.js';
import { buildControlService } from './helpers/control-service-harness.js';

// Solver closure and stagnation (V17-P2): role-review batch 2 (C4 outcome fingerprint, M5 optional closure, r27 no-candidate
// reserve, V6-1 turn wall clock, V7-T1 parity) and the V14-1B registration-order stagnation contract.
// Role-review design (2026-12-04) batch 2: C4 outcome fingerprint + progressDigest.stagnation, M5 optional domain-solver closure.
// Synthetic local data only; every assertion is about mechanical hashes, counts, sequence and tool admission.
const HEADER = '[CTF investigation context]\n';
const SECRET = 'synthetic-output-secret-0123456789';
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

async function server(handler: RequestListener) {
  const s = createServer(handler); await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  temp.register(() => new Promise<void>(r => { s.close(() => r()); s.closeAllConnections(); }));
  return `http://127.0.0.1:${(s.address() as {port: number}).port}`;
}

function fixture(budget: Partial<RunBudget> = {}, target?: string) {
  const root = temp.tempDir('solver-closure-');
  const dirs = {X: join(root, 'workspace/X/materials'), Y: join(root, 'workspace/Y/materials')};
  for (const dir of Object.values(dirs)) mkdirSync(dir, {recursive: true});
  const store = storeIn(temp, root);
  const targetFact = target ? {protocol: 'http' as const, url: target, host: '127.0.0.1', port: Number(new URL(target).port)} : null;
  const service = createStubService(root, {experienceStore: store, expiresAt: Date.now() + 30 * 60000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 40, ...budget}, redactions: [SECRET],
    challenges: [{id: 'X', title: null, target: targetFact, reachability: null, materials: [], materialsDir: dirs.X}, {id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: dirs.Y}]});
  temp.register(() => service.stopAll('cleanup'));
  service.bindRoot('root');
  const solver = (id: string, challenge: string, ref = `ex-${id}`) => {
    bindSession(service, id, 'domain-solver', challenge, Date.now() + 30 * 60000);
    internalsOf(service).executions.set(ref, {ref, childID: id, role: 'domain-solver', state: 'running', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: {status: 'conflict'} as never} as never);
  };
  solver('sx', 'X'); solver('sy', 'Y');
  const {call, next} = createToolCaller(service);
  const before = (session: string, tool: string) => service.handle(session, 'tool.before', {tool: `ctf_${tool.replaceAll('.', '_')}`, callID: `b${next()}`, args: {}}) as Promise<any>;
  const script = async (session: string, name: string, output: string) => call(session, 'workspace.write', {path: `work/${name}`, content: `process.stdout.write(${JSON.stringify(output)})`});
  const run = (session: string, name: string) => call(session, 'job.run', {argv: [process.execPath, name]});
  const state = async (session: string) => {
    const projection = await service.handle(session, 'context.prepare', {placement: 'compacting'}) as any;
    expect(projection.text.startsWith(HEADER)).toBe(true);
    return JSON.parse(projection.text.slice(HEADER.length)).state;
  };
  const digest = () => progressDigest(service.audit as never, {runId: 'A'}) as any;
  const signal = (challenge: string) => digest().stagnation.find((s: any) => s.challenge === challenge);
  const closures = () => service.audit.filter(r => r.op === 'solver.closure');
  return {root, service, solver, call, before, script, run, state, digest, signal, closures};
}

describe('C4: outcomeFingerprint and progressDigest.stagnation', () => {
  it('counts identical outcomes across renamed scripts, resets on changed result, workbook entry or new artifact, and keeps challenges apart', async () => {
    const {root, service, call, script, run, signal, digest} = fixture();
    await script('sx', 'a.js', `same result ${SECRET}`);
    await script('sx', 'b.js', `same result ${SECRET}`);
    await script('sx', 'c.js', 'different result');
    await script('sy', 'a.js', `same result ${SECRET}`);

    await run('sx', 'a.js'); await run('sx', 'b.js'); await run('sy', 'a.js');
    const settled = service.audit.filter(r => r.op === 'tool.settled' && (r.detail as any).tool === 'job.run');
    const fingerprints = settled.map(r => (r.detail as any).outcomeFingerprint);
    expect(fingerprints.every(f => /^[0-9a-f]{16}$/.test(f))).toBe(true);
    // Different script names, identical exit and output: the same mechanical fingerprint, in every challenge.
    expect(new Set(fingerprints).size).toBe(1);
    expect(JSON.stringify(service.audit)).not.toContain(SECRET);
    expect(signal('X')).toEqual({challenge: 'X', consecutiveSameOutcome: 2, lastRepeatedTool: 'job.run', toolsSinceWorkbookChange: 2, closuresSinceReview: 0,
      repeatedOutcomes: [{tool: 'job.run', outcomeFingerprint: fingerprints[0], count: 2}], callsSinceLastHypothesis: 2, hypothesisWritten: false});
    // Y's identical outcome never adds to X's run.
    expect(signal('Y')).toEqual({challenge: 'Y', consecutiveSameOutcome: 1, lastRepeatedTool: null, toolsSinceWorkbookChange: 1, closuresSinceReview: 0, repeatedOutcomes: [], callsSinceLastHypothesis: 1, hypothesisWritten: false});

    await run('sx', 'a.js');
    expect(signal('X')).toMatchObject({consecutiveSameOutcome: 3, toolsSinceWorkbookChange: 3});
    // A changed result breaks the consecutive run but not the cumulative tool count.
    await run('sx', 'c.js');
    expect(signal('X')).toMatchObject({consecutiveSameOutcome: 1, lastRepeatedTool: null, toolsSinceWorkbookChange: 4});
    await run('sx', 'a.js'); await run('sx', 'b.js');
    expect(signal('X')).toMatchObject({consecutiveSameOutcome: 2, toolsSinceWorkbookChange: 6});

    // A workbook entry resets both counters.
    await call('sx', 'recon.note', {slot: 'facts', text: 'synthetic observation recorded'});
    expect(signal('X')).toMatchObject({consecutiveSameOutcome: 0, lastRepeatedTool: null, toolsSinceWorkbookChange: 0});
    await run('sx', 'a.js'); await run('sx', 'b.js');
    expect(signal('X')).toMatchObject({consecutiveSameOutcome: 2, toolsSinceWorkbookChange: 2});

    // A publication with a new sha256 resets; republishing the same bytes does not.
    await call('sx', 'workspace.write', {path: 'work/note.txt', content: 'synthetic material'});
    await call('sx', 'artifact.publish', {source: 'file', path: 'work/note.txt'});
    expect(signal('X')).toMatchObject({consecutiveSameOutcome: 0, toolsSinceWorkbookChange: 0});
    await run('sx', 'a.js'); await run('sx', 'b.js');
    await call('sx', 'artifact.publish', {source: 'file', path: 'work/note.txt'});
    expect(signal('X')).toMatchObject({consecutiveSameOutcome: 2, toolsSinceWorkbookChange: 2});
    expect(signal('X').repeatedOutcomes[0]).toMatchObject({tool: 'job.run', count: 9});
    expect(signal('Y')).toMatchObject({consecutiveSameOutcome: 1, toolsSinceWorkbookChange: 1});
    // The legacy argument-fingerprint signal stays alongside.
    expect(digest().repeated.length).toBeGreaterThan(0);

    const dir = join(root, 'ledger'); mkdirSync(dir);
    const ledger = new ProgressLedger({directory: dir, runId: 'A', redactions: [SECRET]});
    await ledger.initialize();
    for (const record of service.audit) ledger.append(record);
    await ledger.finalize({status: 'completed', model: 'fake/model', budget: {maxModelCalls: 50, maxObservableTokens: 10000}, usage: {availability: 'reported', observableTokens: 0, lowerBound: false}});
    const report = readFileSync(join(dir, 'progress.md'), 'utf8');
    expect(report).toContain('非語義判定');
    expect(report).toContain('- `X`: 最近連續相同結果 2 次（`job.run`）；距上次工作簿條目／新產物發布已執行 2 次；重複結果：`job.run`');
    expect(report).toContain('- `Y`: 最近連續相同結果 1 次；距上次工作簿條目／新產物發布已執行 1 次');
    const jsonl = readFileSync(join(dir, 'progress.jsonl'), 'utf8');
    expect(jsonl).toContain('"outcomeFingerprint"');
    expect(jsonl).not.toContain(SECRET);
  });

  it('fingerprints http.request by status and body hash, not by request arguments', async () => {
    const target = await server((req, res) => { res.statusCode = req.url?.startsWith('/other') ? 404 : 200; res.end(req.url?.startsWith('/other') ? 'missing' : 'same body'); });
    const {call, signal, service} = fixture({}, target);
    await call('sx', 'http.request', {method: 'GET', url: `${target}/one`});
    await call('sx', 'http.request', {method: 'GET', url: `${target}/two?q=1`});
    expect(signal('X')).toMatchObject({consecutiveSameOutcome: 2, lastRepeatedTool: 'http.request', toolsSinceWorkbookChange: 2});
    await call('sx', 'http.request', {method: 'GET', url: `${target}/other`});
    expect(signal('X')).toMatchObject({consecutiveSameOutcome: 1, toolsSinceWorkbookChange: 3});
    const prints = service.audit.filter(r => r.op === 'tool.settled').map(r => (r.detail as any).outcomeFingerprint);
    expect(prints[0]).toBe(prints[1]);
    expect(prints[2]).not.toBe(prints[1]);
  });
});

describe('M5: optional domain-solver closure', () => {
  const finishing = async (f: ReturnType<typeof fixture>) => {
    await f.call('sx', 'workspace.write', {path: 'work/summary.txt', content: 'synthetic summary'});
    expect(await f.call('sx', 'artifact.publish', {source: 'file', path: 'work/summary.txt'})).toHaveProperty('ref');
    expect(await f.call('sx', 'recon.note', {slot: 'facts', text: 'synthetic closing fact'})).toHaveProperty('id');
    expect(await f.call('sx', 'workspace.list', {path: 'work'})).toHaveProperty('entries');
  };

  it('stagnation threshold enters closure, denies exploration, keeps hand-back tools and resets on a new execution', async () => {
    const f = fixture({solverStagnationThreshold: 3});
    await f.script('sx', 'a.js', 'same'); await f.script('sx', 'b.js', 'same'); await f.script('sx', 'c.js', 'same');
    const first = await f.run('sx', 'a.js');
    await f.run('sx', 'b.js');
    expect((await f.state('sx')).closure).toEqual({state: 'exploration', reason: null, stop: null, run_stop: null});
    await f.run('sx', 'c.js');
    expect(f.closures()).toHaveLength(1);
    expect(f.closures()[0]).toMatchObject({sessionID: 'sx', allow: true, role: 'domain-solver', challengeId: 'X',
      detail: {challengeId: 'X', execution: 'ex-sx', trigger: 'stagnation', streak: 3, threshold: 3, tool: 'job.run', outcomeFingerprint: expect.stringMatching(/^[0-9a-f]{16}$/)}});
    expect((await f.state('sx')).closure).toEqual({state: 'closure', reason: 'stagnation', stop: null, run_stop: null});

    for (const tool of ['job.run', 'http.request', 'callback.create']) {
      await expect(f.before('sx', tool)).rejects.toThrow('solver closure: exploration disabled');
      await expect(f.call('sx', tool, {argv: [process.execPath, 'a.js']})).rejects.toThrow('solver closure: exploration disabled');
    }
    expect(await f.call('sx', 'job.read', {job: first.job, stream: 'stdout'})).toMatchObject({state: 'exited'});
    await finishing(f);
    // A workbook entry or new publication does not reopen exploration inside the same execution.
    await expect(f.before('sx', 'job.run')).rejects.toThrow('solver closure');
    expect(f.closures()).toHaveLength(1);
    const digestEvent = f.digest().recent.find((e: any) => e.op === 'solver.closure');
    expect(digestEvent).toMatchObject({kind: 'budget', summary: 'solver closure: stagnation (3 identical job.run outcomes)', facts: {trigger: 'stagnation', streak: 3}});

    // Another solver on another challenge is unaffected.
    await f.script('sy', 'a.js', 'same');
    expect(await f.run('sy', 'a.js')).toMatchObject({state: 'exited'});

    // A new dispatch (new execution ref) starts in exploration.
    internalsOf(f.service).executions.get('ex-sx')!.state = 'completed';
    f.solver('sx', 'X', 'ex-sx-2');
    expect((await f.state('sx')).closure).toEqual({state: 'exploration', reason: null, stop: null, run_stop: null});
    expect(await f.run('sx', 'a.js')).toMatchObject({state: 'exited'});
  });

  it('a workbook entry or a new artifact resets the streak while still exploring', async () => {
    const f = fixture({solverStagnationThreshold: 3});
    await f.script('sx', 'a.js', 'same');
    await f.run('sx', 'a.js'); await f.run('sx', 'a.js');
    await f.call('sx', 'recon.note', {slot: 'facts', text: 'synthetic progress'});
    await f.run('sx', 'a.js'); await f.run('sx', 'a.js');
    await f.call('sx', 'workspace.write', {path: 'work/n.txt', content: 'new material'});
    await f.call('sx', 'artifact.publish', {source: 'file', path: 'work/n.txt'});
    await f.run('sx', 'a.js'); await f.run('sx', 'a.js');
    expect(f.closures()).toHaveLength(0);
    // Republishing identical bytes is not progress.
    await f.call('sx', 'artifact.publish', {source: 'file', path: 'work/n.txt'});
    await f.run('sx', 'a.js');
    expect(f.closures()).toHaveLength(1);
    await expect(f.before('sx', 'job.run')).rejects.toThrow('solver closure');
  });

  it('time reserve enters closure at the first tool check inside the reserve and keeps finishing tools', async () => {
    const f = fixture({solverClosureReserveMs: 60000});
    expect(await f.before('sx', 'job.run')).toMatchObject({allowed: true});
    expect(f.closures()).toHaveLength(0);
    f.service.bindings.get('sx')!.expiresAt = Date.now() + 30000;
    await expect(f.before('sx', 'job.run')).rejects.toThrow('solver closure: exploration disabled');
    expect(f.closures()).toHaveLength(1);
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'time_reserve', reserveMs: 60000, challengeId: 'X', execution: 'ex-sx'});
    expect((f.closures()[0]!.detail as any).remainingMs).toBeLessThanOrEqual(60000);
    await expect(f.before('sx', 'callback.create')).rejects.toThrow('solver closure');
    await finishing(f);
    expect((await f.state('sx')).closure).toEqual({state: 'closure', reason: 'time_reserve', stop: null, run_stop: null});
    expect(f.closures()).toHaveLength(1);
  });

  it('without either threshold the solver never enters closure and keeps the previous closure shape', async () => {
    const f = fixture();
    await f.script('sx', 'a.js', 'same');
    f.service.bindings.get('sx')!.expiresAt = Date.now() + 1000 * 60;
    for (let i = 0; i < 6; i++) expect(await f.run('sx', 'a.js')).toMatchObject({state: 'exited'});
    expect(f.closures()).toHaveLength(0);
    expect(await f.before('sx', 'job.run')).toMatchObject({allowed: true});
    expect((await f.state('sx')).closure).toEqual({state: null, stop: null, run_stop: null});
    expect(f.signal('X')).toMatchObject({consecutiveSameOutcome: 6});
  });

  it('solverClosureAfterModelCalls N=1: the first model call is admitted, then new exploration is refused while hand-back tools stay usable', async () => {
    const f = fixture({solverClosureAfterModelCalls: 1});
    const model = (session: string) => f.service.handle(session, 'model.call', {agent: 'domain-solver'}) as Promise<any>;
    expect((await f.state('sx')).closure).toEqual({state: 'exploration', reason: null, stop: null, run_stop: null});
    await f.script('sx', 'a.js', 'synthetic');
    expect(await model('sx')).toMatchObject({role: 'domain-solver'});
    expect(f.closures()).toHaveLength(1);
    expect(f.closures()[0]).toMatchObject({sessionID: 'sx', allow: true, role: 'domain-solver', challengeId: 'X',
      detail: {challengeId: 'X', execution: 'ex-sx', trigger: 'turn_model_calls', modelCalls: 1, closureAfterModelCalls: 1}});
    expect((await f.state('sx')).closure).toEqual({state: 'closure', reason: 'turn_model_calls', stop: null, run_stop: null});
    for (const tool of ['job.run', 'http.request', 'callback.create']) await expect(f.before('sx', tool)).rejects.toThrow('solver closure: exploration disabled');
    await expect(f.run('sx', 'a.js')).rejects.toThrow('solver closure: exploration disabled');
    await finishing(f);
    // Later model calls in the same execution are still admitted and never record a second closure.
    expect(await model('sx')).toMatchObject({role: 'domain-solver'});
    expect(f.closures()).toHaveLength(1);
    // The other challenge's solver has its own execution counter.
    await f.script('sy', 'a.js', 'synthetic');
    expect(await f.run('sy', 'a.js')).toMatchObject({state: 'exited'});
    const digestEvent = f.digest().recent.find((e: any) => e.op === 'solver.closure');
    expect(digestEvent).toMatchObject({kind: 'budget', summary: 'solver closure: turn_model_calls', facts: {trigger: 'turn_model_calls', modelCalls: 1, closureAfterModelCalls: 1}});

    // A new dispatch/resume (new execution ref) starts in exploration with its own model-call count.
    internalsOf(f.service).executions.get('ex-sx')!.state = 'completed';
    f.solver('sx', 'X', 'ex-sx-2');
    expect((await f.state('sx')).closure).toEqual({state: 'exploration', reason: null, stop: null, run_stop: null});
    expect(await f.run('sx', 'a.js')).toMatchObject({state: 'exited'});
    await model('sx');
    expect(f.closures()).toHaveLength(2);
    expect(f.closures()[1]!.detail).toMatchObject({execution: 'ex-sx-2', modelCalls: 1});

    const dir = join(f.root, 'ledger'); mkdirSync(dir);
    const ledger = new ProgressLedger({directory: dir, runId: 'A', redactions: [SECRET]});
    await ledger.initialize();
    for (const record of f.service.audit) ledger.append(record);
    await ledger.finalize({status: 'completed', model: 'fake/model', budget: {maxModelCalls: 50, maxObservableTokens: 10000}, usage: {availability: 'reported', observableTokens: 0, lowerBound: false}});
    const closureLines = readFileSync(join(dir, 'progress.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter((e: any) => e.op === 'solver.closure');
    expect(closureLines).toHaveLength(2);
    expect(closureLines[0].challenge).toBe('X');
    expect(closureLines[1].challenge).toBe('X');
    expect(closureLines[0].facts).toMatchObject({trigger: 'turn_model_calls', modelCalls: 1, closureAfterModelCalls: 1});
  });

  it('solverClosureAfterModelCalls N=2: exploration stays open after the first call and closes at the second', async () => {
    const f = fixture({solverClosureAfterModelCalls: 2});
    const model = () => f.service.handle('sx', 'model.call', {agent: 'domain-solver'}) as Promise<any>;
    await f.script('sx', 'a.js', 'synthetic');
    await model();
    expect(f.closures()).toHaveLength(0);
    expect(await f.run('sx', 'a.js')).toMatchObject({state: 'exited'});
    await model();
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'turn_model_calls', modelCalls: 2, closureAfterModelCalls: 2});
    await expect(f.before('sx', 'job.run')).rejects.toThrow('solver closure');
  });

  it('rejects invalid thresholds at construction', () => {
    expect(() => fixture({solverStagnationThreshold: 1})).toThrow('invalid solver stagnation threshold');
    expect(() => fixture({solverStagnationThreshold: 2.5})).toThrow('invalid solver stagnation threshold');
    expect(() => fixture({solverClosureReserveMs: 0})).toThrow('invalid solver closure reserve');
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(() => fixture({solverClosureAfterModelCalls: bad})).toThrow('invalid solver closure model calls');
  });

  it('release profile accepts valid solver closure budget fields and rejects invalid values', async () => {
    const dir = temp.tempDir('solver-profile-');
    const write = (name: string, extraBudget: Record<string, unknown>) => {
      const file = join(dir, name);
      writeFileSync(file, JSON.stringify({
        profileId: 'synthetic-solver-closure',
        pi: {configPath: './pi.json'},
        reference: {enabled: false},
        budget: {wallClockMs: 600000, maxSteps: 50, maxToolJobs: 20, maxObservableTokens: 50000, ...extraBudget},
        os: {platform: 'macos'}
      }));
      return file;
    };
    const ok = await loadReleaseProfile(write('ok.json', {solverStagnationThreshold: 5, solverClosureReserveMs: 120000}));
    expect(ok.budget.solverStagnationThreshold).toBe(5);
    expect(ok.budget.solverClosureReserveMs).toBe(120000);
    await expect(loadReleaseProfile(write('bad-stagnation.json', {solverStagnationThreshold: 1}))).rejects.toThrow('invalid budget.solverStagnationThreshold');
    await expect(loadReleaseProfile(write('bad-reserve.json', {solverClosureReserveMs: 0}))).rejects.toThrow('invalid budget.solverClosureReserveMs');
    const calls = await loadReleaseProfile(write('ok-calls.json', {solverClosureAfterModelCalls: 1}));
    expect(calls.budget.solverClosureAfterModelCalls).toBe(1);
    expect((await loadReleaseProfile(write('no-calls.json', {}))).budget.solverClosureAfterModelCalls).toBeUndefined();
    for (const [i, bad] of [0, -3, 2.5, '4', Number.MAX_SAFE_INTEGER + 1].entries())
      await expect(loadReleaseProfile(write(`bad-calls-${i}.json`, {solverClosureAfterModelCalls: bad}))).rejects.toThrow('invalid budget.solverClosureAfterModelCalls');
  });

  it('tracks closuresSinceReview across exploration closures, ignores time_reserve, resets on scoped/legacy Critic notes and proposed candidates, and renders closure-only rows cleanly', async () => {
    const f = fixture({solverClosureAfterModelCalls: 1, solverClosureReserveMs: 60000});
    bindSession(f.service, 'critic', 'recovery-critic', undefined, Date.now() + 30 * 60000);
    const model = (session: string) => f.service.handle(session, 'model.call', {agent: 'domain-solver'}) as Promise<any>;

    // Pure closure without any job.run/http.request outcome fingerprints on X and Y.
    await model('sx');
    await model('sy');
    expect(f.signal('X')).toEqual({challenge: 'X', consecutiveSameOutcome: 0, lastRepeatedTool: null, toolsSinceWorkbookChange: 0, closuresSinceReview: 1, repeatedOutcomes: [], callsSinceLastHypothesis: 0, hypothesisWritten: false});
    expect(f.signal('Y')).toEqual({challenge: 'Y', consecutiveSameOutcome: 0, lastRepeatedTool: null, toolsSinceWorkbookChange: 0, closuresSinceReview: 1, repeatedOutcomes: [], callsSinceLastHypothesis: 0, hypothesisWritten: false});

    // Pure-closure markdown rendering must distinguish missing outcome fingerprints from 0 identical outcomes.
    const dir1 = join(f.root, 'ledger-pure'); mkdirSync(dir1);
    const ledger1 = new ProgressLedger({directory: dir1, runId: 'P', redactions: [SECRET]});
    await ledger1.initialize();
    for (const record of f.service.audit) ledger1.append(record);
    await ledger1.finalize({status: 'completed', model: 'fake/model', budget: {maxModelCalls: 50, maxObservableTokens: 10000}, usage: {availability: 'reported', observableTokens: 0, lowerBound: false}});
    const md1 = readFileSync(join(dir1, 'progress.md'), 'utf8');
    expect(md1).toContain('- `X`: 無工具結果指紋；自上次 Critic／候選後觸發探索 closure 1 次');
    expect(md1).not.toContain('- `X`: 最近連續相同結果 0 次');

    // Second exploration closure on X increments only X.
    internalsOf(f.service).executions.get('ex-sx')!.state = 'completed';
    f.solver('sx', 'X', 'ex-sx-2');
    await model('sx');
    expect(f.signal('X')).toMatchObject({closuresSinceReview: 2});
    expect(f.signal('Y')).toMatchObject({closuresSinceReview: 1});

    // time_reserve closure does not increment closuresSinceReview.
    internalsOf(f.service).executions.get('ex-sy')!.state = 'completed';
    f.solver('sy', 'Y', 'ex-sy-2');
    f.service.bindings.get('sy')!.expiresAt = Date.now() + 30000;
    await expect(f.before('sy', 'job.run')).rejects.toThrow('solver closure');
    expect(f.signal('Y')).toMatchObject({closuresSinceReview: 1});

    // Scoped Critic note on X resets only X (Y stays at 1).
    await f.call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'synthetic scoped review', challenge: 'X', required_checks: ['synthetic check']});
    expect(f.signal('X')).toBeUndefined();
    expect(f.signal('Y')).toMatchObject({closuresSinceReview: 1});

    // Legacy Critic note without challenge resets all tracked challenges (Y -> 0).
    await f.call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'synthetic legacy review'});
    expect(f.signal('Y')).toBeUndefined();

    // Candidate registration (proposed or omitted status) resets closuresSinceReview; withdrawn does not.
    internalsOf(f.service).executions.get('ex-sx-2')!.state = 'completed';
    f.solver('sx', 'X', 'ex-sx-3');
    await f.script('sx', 'a.js', 'synthetic');
    await f.run('sx', 'a.js');
    await model('sx');
    expect(f.signal('X')).toMatchObject({closuresSinceReview: 1});

    // Render mixed outcome + closure markdown row.
    const dir2 = join(f.root, 'ledger-mixed'); mkdirSync(dir2);
    const ledger2 = new ProgressLedger({directory: dir2, runId: 'M', redactions: [SECRET]});
    await ledger2.initialize();
    for (const record of f.service.audit) ledger2.append(record);
    await ledger2.finalize({status: 'completed', model: 'fake/model', budget: {maxModelCalls: 50, maxObservableTokens: 10000}, usage: {availability: 'reported', observableTokens: 0, lowerBound: false}});
    const md2 = readFileSync(join(dir2, 'progress.md'), 'utf8');
    expect(md2).toContain('自上次 Critic／候選後觸發探索 closure 1 次');

    await f.call('sx', 'workspace.write', {path: 'work/cand.txt', content: 'flag{synthetic}'});
    const pub = await f.call('sx', 'artifact.publish', {source: 'file', path: 'work/cand.txt'});
    const cand = await f.call('sx', 'recon.note', {slot: 'candidate', text: 'synthetic candidate', evidence_refs: [pub.ref]});
    expect(f.signal('X')).toMatchObject({closuresSinceReview: 0});

    // Closure after candidate followed by withdrawal does NOT reset closuresSinceReview.
    internalsOf(f.service).executions.get('ex-sx-3')!.state = 'completed';
    f.solver('sx', 'X', 'ex-sx-4');
    await model('sx');
    expect(f.signal('X')).toMatchObject({closuresSinceReview: 1});
    await f.call('sx', 'recon.note', {slot: 'candidate', status: 'withdrawn', supersedes: cand.id, text: 'synthetic withdrawn'});
    expect(f.signal('X')).toMatchObject({closuresSinceReview: 1});
  });
});

// r27: optional no-candidate time reserve. Fixed Date.now; the reserve choice reads only publications and workbook rows of this run/challenge.
describe('r27: solverClosureNoCandidateReserveMs', () => {
  const FULL = 480000, SMALL = 120000;
  let now = 1_900_000_000_000;
  const freeze = () => { now = 1_900_000_000_000; const spy = vi.spyOn(Date, 'now').mockImplementation(() => now); temp.register(() => spy.mockRestore()); };
  const setup = (budget: Partial<RunBudget> = {solverClosureReserveMs: FULL, solverClosureNoCandidateReserveMs: SMALL}) => {
    const f = fixture(budget);
    freeze();
    const remaining = (session: string, ms: number) => { f.service.bindings.get(session)!.expiresAt = now + ms; };
    const check = async (session: string) => outcomeOf(f.before(session, 'job.run'));
    const fakePackages = (entries: Array<{run: string; challenge: string; kind: string}>) => {
      const real = f.service.publicationSnapshot.bind(f.service);
      (f.service as any).publicationSnapshot = () => [...real(), ...entries.map((s, i) => ({ref: `pkg-${i}`, sha256: '0'.repeat(64), size: 1, source: {...s, sessionID: 'eng', execution: null}}))];
    };
    return {...f, remaining, check, fakePackages};
  };
  const outcomeOf = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message);

  it('without candidates uses the smaller reserve with an inclusive boundary and records one event', async () => {
    const f = setup();
    f.remaining('sx', 300000); expect(await f.check('sx')).toBe('allowed');
    f.remaining('sx', SMALL + 1); expect(await f.check('sx')).toBe('allowed');
    expect(f.closures()).toHaveLength(0);
    f.remaining('sx', SMALL); expect(await f.check('sx')).toMatch('solver closure');
    expect(f.closures()).toHaveLength(1);
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'time_reserve', remainingMs: SMALL, reserveMs: SMALL, execution: 'ex-sx'});
    f.remaining('sx', 60000); expect(await f.check('sx')).toMatch('solver closure');
    expect(f.closures()).toHaveLength(1);
    f.remaining('sx', 0); expect(await f.check('sx')).toMatch('binding lapsed');
    f.remaining('sx', -5); expect(await f.check('sx')).toMatch('binding lapsed');
  });

  it('a candidate withdrawn while exploring keeps the smaller reserve; another active proposed candidate restores the full one', async () => {
    const f = setup();
    f.remaining('sx', 600000);
    const cand = await f.call('sx', 'recon.note', {slot: 'candidate', text: 'synthetic candidate'});
    await f.call('sx', 'recon.note', {slot: 'candidate', text: 'synthetic candidate', status: 'withdrawn', supersedes: cand.id});
    f.remaining('sx', 300000); expect(await f.check('sx')).toBe('allowed');
    expect(f.closures()).toHaveLength(0);
    await f.call('sx', 'recon.note', {slot: 'candidate', text: 'another synthetic candidate'});
    expect(await f.check('sx')).toMatch('solver closure');
    expect(f.closures()).toHaveLength(1);
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'time_reserve', remainingMs: 300000, reserveMs: FULL});
  });

  it('closure is one-way within an execution; the next execution re-evaluates from its own state', async () => {
    const f = setup();
    f.remaining('sx', 300000);
    const cand = await f.call('sx', 'recon.note', {slot: 'candidate', text: 'synthetic candidate'});
    expect(await f.check('sx')).toMatch('solver closure');
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'time_reserve', reserveMs: FULL});
    await f.call('sx', 'recon.note', {slot: 'candidate', text: 'synthetic candidate', status: 'withdrawn', supersedes: cand.id});
    expect(await f.check('sx')).toMatch('solver closure');
    expect((await f.state('sx')).closure).toEqual({state: 'closure', reason: 'time_reserve', stop: null, run_stop: null});
    expect(f.closures()).toHaveLength(1);
    internalsOf(f.service).executions.get('ex-sx')!.state = 'completed';
    f.solver('sx', 'X', 'ex-sx-2');
    f.remaining('sx', 300000);
    expect(await f.check('sx')).toBe('allowed');
    expect((await f.state('sx')).closure).toEqual({state: 'exploration', reason: null, stop: null, run_stop: null});
    expect(f.closures()).toHaveLength(1);
  });

  it('a plain artifact does not count; another run\'s package does not count; this run\'s package does', async () => {
    const f = setup();
    f.remaining('sx', 300000);
    await f.call('sx', 'workspace.write', {path: 'work/note.txt', content: 'synthetic'});
    await f.call('sx', 'artifact.publish', {source: 'file', path: 'work/note.txt'});
    expect(f.service.publicationSnapshot().some(p => p.source.challenge === 'X' && p.source.kind === 'file')).toBe(true);
    expect(await f.check('sx')).toBe('allowed');
    f.fakePackages([{run: 'B', challenge: 'X', kind: 'package'}, {run: 'A', challenge: 'Y', kind: 'package'}]);
    expect(await f.check('sx')).toBe('allowed');
    expect(f.closures()).toHaveLength(0);
    f.fakePackages([{run: 'A', challenge: 'X', kind: 'package'}]);
    expect(await f.check('sx')).toMatch('solver closure');
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'time_reserve', reserveMs: FULL, challengeId: 'X'});
  });

  it('a candidate on one challenge does not change another challenge\'s reserve', async () => {
    const f = setup();
    f.remaining('sx', 300000); f.remaining('sy', 300000);
    await f.call('sx', 'recon.note', {slot: 'candidate', text: 'synthetic candidate on X'});
    expect(await f.check('sy')).toBe('allowed');
    expect(await f.check('sx')).toMatch('solver closure');
    expect(f.closures().map(r => (r.detail as any).challengeId)).toEqual(['X']);
  });

  it('an unavailable workbook (disabled or no store) keeps the full reserve', async () => {
    const off = setup();
    internalsOf(off.service).options.context = {workbook: false};
    off.remaining('sx', 300000);
    expect(await off.check('sx')).toMatch('solver closure');
    expect(off.closures()[0]!.detail).toMatchObject({reserveMs: FULL});
    const none = setup();
    internalsOf(none.service).options.experienceStore = undefined;
    none.remaining('sx', 300000);
    expect(await none.check('sx')).toMatch('solver closure');
    expect(none.closures()[0]!.detail).toMatchObject({reserveMs: FULL});
  });

  it('without the field the single reserve applies unchanged', async () => {
    const f = setup({solverClosureReserveMs: FULL});
    f.remaining('sx', 300000);
    expect(await f.check('sx')).toMatch('solver closure');
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'time_reserve', remainingMs: 300000, reserveMs: FULL});
  });

  it('ControlService, loadReleaseProfile and the JSON schema agree on valid and invalid values', async () => {
    const dir = temp.tempDir('solver-nocand-profile-');
    let i = 0;
    const load = (extraBudget: Record<string, unknown>) => {
      const file = join(dir, `p${++i}.json`);
      writeFileSync(file, JSON.stringify({profileId: 'synthetic-nocand', pi: {configPath: './pi.json'}, reference: {enabled: false},
        budget: {wallClockMs: 600000, maxSteps: 50, maxToolJobs: 20, maxObservableTokens: 50000, ...extraBudget}, os: {platform: 'macos'}}));
      return loadReleaseProfile(file);
    };
    const schema = JSON.parse(readFileSync('config/release-profile.schema.json', 'utf8'));
    const budgetSchema = schema.properties.budget;
    const field = budgetSchema.properties.solverClosureNoCandidateReserveMs;
    expect(field).toMatchObject({type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER});
    expect(budgetSchema.dependentRequired.solverClosureNoCandidateReserveMs).toEqual(['solverClosureReserveMs']);
    expect(budgetSchema.properties).toMatchObject({
      allowHttpBatch: {type: 'boolean'}, allowCallbackRespond: {type: 'boolean'},
      solverStagnationThreshold: {type: 'integer', minimum: 2}, solverClosureReserveMs: {type: 'integer', minimum: 1}, solverClosureAfterModelCalls: {type: 'integer', minimum: 1}
    });
    const schemaAccepts = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= field.minimum && v <= field.maximum;

    expect((await load({})).budget.solverClosureNoCandidateReserveMs).toBeUndefined();
    expect(() => fixture({})).not.toThrow();
    for (const ok of [1, SMALL, FULL]) {
      expect((await load({solverClosureReserveMs: FULL, solverClosureNoCandidateReserveMs: ok})).budget.solverClosureNoCandidateReserveMs).toBe(ok);
      expect(() => fixture({solverClosureReserveMs: FULL, solverClosureNoCandidateReserveMs: ok})).not.toThrow();
      expect(schemaAccepts(ok)).toBe(true);
    }
    // Missing reserve: rejected by both entries and by the schema's dependentRequired.
    await expect(load({solverClosureNoCandidateReserveMs: SMALL})).rejects.toThrow('invalid budget.solverClosureNoCandidateReserveMs');
    expect(() => fixture({solverClosureNoCandidateReserveMs: SMALL})).toThrow('invalid solver closure no-candidate reserve');
    // Larger than the reserve: a cross-field rule the schema cannot state; both entries reject it.
    await expect(load({solverClosureReserveMs: FULL, solverClosureNoCandidateReserveMs: FULL + 1})).rejects.toThrow('invalid budget.solverClosureNoCandidateReserveMs');
    expect(() => fixture({solverClosureReserveMs: FULL, solverClosureNoCandidateReserveMs: FULL + 1})).toThrow('invalid solver closure no-candidate reserve');
    for (const bad of [0, -1, 1.5, '120000', Number.MAX_SAFE_INTEGER + 1]) {
      expect(schemaAccepts(bad)).toBe(false);
      await expect(load({solverClosureReserveMs: Number.MAX_SAFE_INTEGER, solverClosureNoCandidateReserveMs: bad})).rejects.toThrow('invalid budget.solverClosureNoCandidateReserveMs');
      expect(() => fixture({solverClosureReserveMs: Number.MAX_SAFE_INTEGER, solverClosureNoCandidateReserveMs: bad as number})).toThrow('invalid solver closure no-candidate reserve');
    }
  });
});

// V6 §2.1: optional turn wall-clock soft closure (budget.solverClosureAfterTurnMs, trigger turn_wall_clock). Date.now is frozen and
// advanced by hand; every assertion is about host-computed time, admission order, audit records and their numeric projection.
describe('V6-1: solverClosureAfterTurnMs (turn_wall_clock)', () => {
  const TURN = 600000;
  let now = 0;
  const freeze = () => { now = Date.now(); const spy = vi.spyOn(Date, 'now').mockImplementation(() => now); temp.register(() => spy.mockRestore()); };
  const outcomeOf = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message);
  const setup = (budget: Partial<RunBudget> = {solverClosureAfterTurnMs: TURN}) => {
    freeze();
    const f = fixture(budget);
    const dispatched = (ref: string, at: number) => { internalsOf(f.service).executions.get(ref)!.dispatchedAt = at; };
    const model = (session: string, body: object = {}) => f.service.handle(session, 'model.call', {agent: 'domain-solver', ...body}) as Promise<any>;
    const check = (session: string, tool = 'job.run') => outcomeOf(f.before(session, tool));
    return {...f, dispatched, model, check};
  };
  const writeLedger = async (root: string, name: string, audit: readonly unknown[]) => {
    const dir = join(root, name); mkdirSync(dir);
    const ledger = new ProgressLedger({directory: dir, runId: 'A', redactions: [SECRET]});
    await ledger.initialize();
    for (const record of audit) ledger.append(record as never);
    await ledger.finalize({status: 'completed', model: 'fake/model', budget: {maxModelCalls: 50, maxObservableTokens: 10000}, usage: {availability: 'reported', observableTokens: 0, lowerBound: false}});
    return readFileSync(join(dir, 'progress.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter((e: any) => e.op === 'solver.closure');
  };

  it('schema, loadReleaseProfile and ControlService agree on 1..MAX_SAFE_INTEGER and reject out-of-range values', async () => {
    const schema = JSON.parse(readFileSync('config/release-profile.schema.json', 'utf8'));
    const field = schema.properties.budget.properties.solverClosureAfterTurnMs;
    expect(field).toMatchObject({type: 'integer', minimum: 1, maximum: 9007199254740991});
    expect(schema.properties.budget.dependentRequired).not.toHaveProperty('solverClosureAfterTurnMs');
    const schemaAccepts = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= field.minimum && v <= field.maximum;
    const dir = temp.tempDir('solver-turn-profile-');
    let i = 0;
    const load = (extraBudget: Record<string, unknown>) => {
      const file = join(dir, `p${++i}.json`);
      writeFileSync(file, JSON.stringify({profileId: 'synthetic-turn', pi: {configPath: './pi.json'}, reference: {enabled: false},
        budget: {wallClockMs: 600000, maxSteps: 50, maxToolJobs: 20, maxObservableTokens: 50000, ...extraBudget}, os: {platform: 'macos'}}));
      return loadReleaseProfile(file);
    };
    expect((await load({})).budget.solverClosureAfterTurnMs).toBeUndefined();
    for (const ok of [1, TURN, Number.MAX_SAFE_INTEGER]) {
      expect(schemaAccepts(ok)).toBe(true);
      expect((await load({solverClosureAfterTurnMs: ok})).budget.solverClosureAfterTurnMs).toBe(ok);
      expect(() => fixture({solverClosureAfterTurnMs: ok})).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(schemaAccepts(bad)).toBe(false);
      await expect(load({solverClosureAfterTurnMs: bad})).rejects.toThrow('invalid budget.solverClosureAfterTurnMs');
      expect(() => fixture({solverClosureAfterTurnMs: bad})).toThrow('invalid solver closure after turn ms');
    }
    for (const bad of ['600000', null, true, [TURN]]) {
      expect(schemaAccepts(bad)).toBe(false);
      await expect(load({solverClosureAfterTurnMs: bad})).rejects.toThrow('invalid budget.solverClosureAfterTurnMs');
    }
    // Existing eval examples stay untouched (no new field).
    for (const tier of ['baseline', 'smoke', 'standard', 'long'])
      expect(readFileSync(`config/release-profile.eval-${tier}.example.json`, 'utf8')).not.toContain('solverClosureAfterTurnMs');
  });

  it('context.prepare enters closure at the inclusive boundary, denies exploration, keeps hand-back tools and leaves the other challenge alone', async () => {
    const f = setup();
    const start = now;
    f.dispatched('ex-sx', start);
    f.dispatched('ex-sy', start + 120000);
    // Configured shape even before any trigger.
    expect((await f.state('sx')).closure).toEqual({state: 'exploration', reason: null, stop: null, run_stop: null});
    now = start + TURN - 1;
    expect((await f.state('sx')).closure).toEqual({state: 'exploration', reason: null, stop: null, run_stop: null});
    expect(f.closures()).toHaveLength(0);
    now = start + TURN;
    const st = await f.state('sx');
    expect(st.closure).toEqual({state: 'closure', reason: 'turn_wall_clock', stop: null, run_stop: null});
    // Same `now` for the display minutes and the closure decision.
    expect(st.budget.turn_elapsed_min).toBe(TURN / 60000);
    expect(f.closures()).toHaveLength(1);
    expect(f.closures()[0]).toMatchObject({sessionID: 'sx', allow: true, role: 'domain-solver', challengeId: 'X',
      detail: {challengeId: 'X', execution: 'ex-sx', trigger: 'turn_wall_clock', turnElapsedMs: TURN, closureAfterTurnMs: TURN}});
    for (const tool of ['job.run', 'http.request', 'http.batch', 'callback.create']) expect(await f.check('sx', tool)).toMatch('solver closure: exploration disabled');
    await f.call('sx', 'workspace.write', {path: 'work/summary.txt', content: 'synthetic summary'});
    expect(await f.call('sx', 'artifact.publish', {source: 'file', path: 'work/summary.txt'})).toHaveProperty('ref');
    expect(await f.call('sx', 'recon.note', {slot: 'facts', text: 'synthetic closing fact'})).toHaveProperty('id');
    expect(await f.call('sx', 'workspace.list', {path: 'work'})).toHaveProperty('entries');
    // One-way: later checks never record a second closure.
    now = start + TURN + 300000;
    expect(await f.check('sx')).toMatch('solver closure');
    expect(f.closures()).toHaveLength(1);
    // Y was dispatched 2 minutes later: its own clock, its own closure.
    now = start + TURN + 119999;
    expect(await f.check('sy')).toBe('allowed');
    now = start + TURN + 120000;
    expect(await f.check('sy')).toMatch('solver closure');
    expect(f.closures().map(r => [(r.detail as any).challengeId, (r.detail as any).turnElapsedMs])).toEqual([['X', TURN], ['Y', TURN]]);
    const digestEvent = f.digest().recent.find((e: any) => e.op === 'solver.closure');
    expect(digestEvent).toMatchObject({kind: 'budget', summary: 'solver closure: turn_wall_clock', facts: {trigger: 'turn_wall_clock', turnElapsedMs: TURN, closureAfterTurnMs: TURN}});
  });

  it('tool.before observes the threshold without a prior projection; a hand-built execution without dispatchedAt never triggers', async () => {
    const f = setup({solverClosureAfterTurnMs: 1000});
    const start = now;
    f.dispatched('ex-sx', start);
    now = start + 999;
    expect(await f.check('sx')).toBe('allowed');
    now = start + 1500;
    expect(await f.check('sx')).toMatch('solver closure: exploration disabled');
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'turn_wall_clock', turnElapsedMs: 1500, closureAfterTurnMs: 1000, execution: 'ex-sx'});
    // ex-sy has no dispatchedAt: no trigger through tool.before, context.prepare or model admission.
    now = start + 20 * 60000;
    expect(await f.check('sy')).toBe('allowed');
    expect((await f.state('sy')).closure).toEqual({state: 'exploration', reason: null, stop: null, run_stop: null});
    expect(await f.model('sy')).toMatchObject({role: 'domain-solver'});
    expect(await f.check('sy')).toBe('allowed');
    expect(f.closures()).toHaveLength(1);
    // A clock that moved backwards clamps at 0 and never triggers.
    f.dispatched('ex-sy', now + 60000);
    expect(await f.check('sy')).toBe('allowed');
    expect(f.closures()).toHaveLength(1);
  });

  it('admit(): the reached wall clock wins over simultaneously reached model calls, and the call itself is still admitted', async () => {
    const f = setup({solverClosureAfterTurnMs: TURN, solverClosureAfterModelCalls: 1});
    const start = now;
    f.dispatched('ex-sx', start);
    now = start + TURN;
    const admittedBefore = (f.service as any).admitted;
    expect(await f.model('sx')).toMatchObject({role: 'domain-solver'});
    expect((f.service as any).admitted).toBe(admittedBefore + 1);
    expect(f.closures()).toHaveLength(1);
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'turn_wall_clock', turnElapsedMs: TURN, closureAfterTurnMs: TURN});
    expect(f.closures()[0]!.detail).not.toHaveProperty('modelCalls');
    expect(await f.check('sx')).toMatch('solver closure');
    // Later calls are admitted and never add a second closure.
    expect(await f.model('sx')).toMatchObject({role: 'domain-solver'});
    expect(f.closures()).toHaveLength(1);
  });

  it('admit(): whichever trigger is reached first wins — model calls before the wall clock, wall clock before model calls', async () => {
    const calls = setup({solverClosureAfterTurnMs: TURN, solverClosureAfterModelCalls: 2});
    const start = now;
    calls.dispatched('ex-sx', start);
    await calls.model('sx');
    expect(calls.closures()).toHaveLength(0);
    now = start + 1000;
    await calls.model('sx');
    expect(calls.closures().map(r => (r.detail as any).trigger)).toEqual(['turn_model_calls']);
    expect(calls.closures()[0]!.detail).toMatchObject({modelCalls: 2, closureAfterModelCalls: 2});
    now = start + TURN * 2;
    expect((await calls.state('sx')).closure).toMatchObject({state: 'closure', reason: 'turn_model_calls'});
    expect(calls.closures()).toHaveLength(1);

    const wall = setup({solverClosureAfterTurnMs: TURN, solverClosureAfterModelCalls: 3});
    const s2 = now;
    wall.dispatched('ex-sx', s2);
    await wall.model('sx');
    now = s2 + TURN;
    await wall.model('sx');
    expect(wall.closures().map(r => (r.detail as any).trigger)).toEqual(['turn_wall_clock']);
    await wall.model('sx');
    expect(wall.closures()).toHaveLength(1);
    expect((await wall.state('sx')).closure).toMatchObject({state: 'closure', reason: 'turn_wall_clock'});
  });

  it('admit(): an active time reserve wins regardless of the wall clock or a missing dispatchedAt, even when model calls are reached', async () => {
    const reserve = {solverClosureAfterTurnMs: TURN, solverClosureAfterModelCalls: 1, solverClosureReserveMs: 60000};
    // Wall clock not reached.
    const a = setup(reserve);
    a.dispatched('ex-sx', now);
    a.service.bindings.get('sx')!.expiresAt = now + 30000;
    expect(await a.model('sx')).toMatchObject({role: 'domain-solver'});
    expect(a.closures().map(r => (r.detail as any).trigger)).toEqual(['time_reserve']);
    expect(a.closures()[0]!.detail).toMatchObject({remainingMs: 30000, reserveMs: 60000});
    // dispatchedAt missing (ex-sy).
    a.service.bindings.get('sy')!.expiresAt = now + 30000;
    expect(await a.model('sy')).toMatchObject({role: 'domain-solver'});
    expect(a.closures().map(r => [(r.detail as any).challengeId, (r.detail as any).trigger])).toEqual([['X', 'time_reserve'], ['Y', 'time_reserve']]);
    // Wall clock also reached.
    const b = setup(reserve);
    b.dispatched('ex-sx', now - TURN);
    b.service.bindings.get('sx')!.expiresAt = now + 30000;
    await b.model('sx');
    expect(b.closures().map(r => (r.detail as any).trigger)).toEqual(['time_reserve']);
    // Not in the reserve: the wall clock is next.
    const c = setup(reserve);
    c.dispatched('ex-sx', now - TURN);
    await c.model('sx');
    expect(c.closures().map(r => (r.detail as any).trigger)).toEqual(['turn_wall_clock']);
  });

  it('V27: admit() uses the same order without solverClosureAfterTurnMs — an active time reserve wins over reached model calls', async () => {
    const f = setup({solverClosureAfterModelCalls: 1, solverClosureReserveMs: 60000});
    f.dispatched('ex-sx', now - 24 * 3600000);
    f.service.bindings.get('sx')!.expiresAt = now + 30000;
    expect(await f.model('sx')).toMatchObject({role: 'domain-solver'});
    expect(f.closures().map(r => (r.detail as any).trigger)).toEqual(['time_reserve']);
    expect(f.closures()[0]!.detail).toMatchObject({remainingMs: 30000, reserveMs: 60000});
    // Outside the reserve the model-call trigger keeps its own reason, however old the turn is.
    const g = setup({solverClosureAfterModelCalls: 2, solverClosureReserveMs: 60000});
    g.dispatched('ex-sx', now - 24 * 3600000);
    await g.model('sx');
    expect(await g.check('sx')).toBe('allowed');
    expect((await g.state('sx')).closure).toEqual({state: 'exploration', reason: null, stop: null, run_stop: null});
    expect(g.closures()).toHaveLength(0);
    await g.model('sx');
    expect(g.closures().map(r => (r.detail as any).trigger)).toEqual(['turn_model_calls']);
  });

  it('V27: the reserve alone is judged at admit(); the call that first triggers it is admitted and costs no grace', async () => {
    const f = setup({solverClosureReserveMs: 60000, solverClosureGraceCalls: 2});
    const binding = f.service.bindings.get('sx')!, closure = () => internalsOf(f.service).solverClosures.get('ex-sx');
    binding.expiresAt = now + 60001;
    await f.model('sx');
    expect([f.closures().length, closure()!.state]).toEqual([0, 'exploration']);
    binding.expiresAt = now + 60000;
    expect(await f.model('sx')).toMatchObject({role: 'domain-solver'});
    expect(f.closures().map(r => (r.detail as any).trigger)).toEqual(['time_reserve']);
    expect(closure()).toMatchObject({state: 'closure', reason: 'time_reserve', closureCalls: 0});
    await f.model('sx');
    expect(closure()!.closureCalls).toBe(1);
    expect(f.closures()).toHaveLength(1);
  });

  it('V27: context pressure is judged last; a missing dispatchedAt only skips the wall clock', async () => {
    const saturated = {requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 1024};
    const f = setup({solverClosureReserveMs: 60000, contextClosureMinOutputTokens: 4096});
    f.service.bindings.get('sx')!.expiresAt = now + 30000;
    await f.model('sx', saturated);
    await f.model('sy', saturated);
    expect(f.closures().map(r => [(r.detail as any).challengeId, (r.detail as any).trigger])).toEqual([['X', 'time_reserve'], ['Y', 'context_pressure']]);
    // ex-sx has no dispatchedAt here.
    const g = setup({solverClosureAfterTurnMs: 1, solverClosureAfterModelCalls: 1});
    await g.model('sx');
    expect(g.closures().map(r => (r.detail as any).trigger)).toEqual(['turn_model_calls']);
  });

  it('V27: an established closure keeps its reason when another trigger is reached at a later admit()', async () => {
    const f = setup({solverClosureAfterModelCalls: 1, solverClosureReserveMs: 60000});
    await f.model('sx');
    f.service.bindings.get('sx')!.expiresAt = now + 30000;
    await f.model('sx');
    expect(f.closures().map(r => (r.detail as any).trigger)).toEqual(['turn_model_calls']);
    expect((await f.state('sx')).closure).toMatchObject({state: 'closure', reason: 'turn_model_calls'});
  });

  it('records closuresSinceReview at entry (before hand-back), keeps it after hand-back and after isolation, and drives the V5-2 recommendation and assign warning', async () => {
    const f = setup();
    const start = now;
    f.dispatched('ex-sx', start);
    const execution = () => f.service.executionSnapshot().find(e => e.ref === 'ex-sx')!;
    const facts = () => internalsOf(f.service).decisionFacts(execution());
    const assign = async () => {
      await f.call('root', 'challenge.unassign', {role: 'domain-solver'});
      return f.call('root', 'challenge.assign', {role: 'domain-solver', challenge: 'X'});
    };
    const warning = (n: number) => `X: closures_since_review=${n} with no candidate and no recovery-critic review since closure — dispatch recovery-critic (0 jobs, read-only) before continuing the same domain-solver route`;
    expect(facts()).not.toHaveProperty('closuresSinceReview');
    now = start + TURN;
    expect(await f.check('sx')).toMatch('solver closure');
    // Before hand-back: execution still running.
    expect(execution().state).toBe('running');
    expect(internalsOf(f.service).closuresSinceReview('X')).toBe(1);
    expect(f.signal('X')).toMatchObject({closuresSinceReview: 1});
    expect(facts()).toMatchObject({closuresSinceReview: 1, criticReviewRecommended: true});
    expect(internalsOf(f.service).criticReviewRecommended('Y', now)).toBe(false);
    // After hand-back.
    for (const e of internalsOf(f.service).executions.values()) e.state = 'completed';
    expect(facts()).toMatchObject({closuresSinceReview: 1, criticReviewRecommended: true});
    expect(await assign()).toEqual({challenge: 'X', warnings: [warning(1)]});
    // After a reliability isolation of a later X solver: the count survives.
    f.solver('sx', 'X', 'ex-sx-2');
    f.dispatched('ex-sx-2', now);
    now += TURN;
    expect(await f.check('sx')).toMatch('solver closure');
    await f.service.isolateChildReliabilityStop('sx', 'model_request_timeout');
    expect(f.service.audit.some(a => a.op === 'model.child_isolated')).toBe(true);
    expect(internalsOf(f.service).closuresSinceReview('X')).toBe(2);
    expect(f.signal('X')).toMatchObject({closuresSinceReview: 2});
    for (const e of internalsOf(f.service).executions.values()) if (e.state === 'running') e.state = 'failed';
    expect(await assign()).toEqual({challenge: 'X', warnings: [warning(2)]});
    // A scoped Critic note resets it.
    bindSession(f.service, 'critic', 'recovery-critic', undefined, now + 30 * 60000, now);
    await f.call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'synthetic scoped review', challenge: 'X', required_checks: ['synthetic check']});
    expect(internalsOf(f.service).closuresSinceReview('X')).toBe(0);
    expect(await assign()).toEqual({challenge: 'X'});
  });

  it('real dispatch lifecycle: no trigger while starting, startup delay counts from dispatch, and a task_id resume restarts the clock', async () => {
    freeze();
    const root = temp.tempDir('solver-turn-dispatch-');
    const materialsDir = join(root, 'X/materials'); mkdirSync(materialsDir, {recursive: true});
    let c!: ControlService;
    const client = {session: {
      get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root', agent: 'domain-solver'}}),
      messages: dispatchTranscript(() => c),
      children: async () => ({data: []}), abort: async () => ({data: true})}};
    c = buildControlService({client: client as never, runId: 'A', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: now + 60 * 60000,
      budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 20, solverClosureAfterTurnMs: TURN},
      challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir}]});
    c.bindRoot('root');
    temp.register(() => c.stopAll('cleanup'));
    const closures = () => c.audit.filter(r => r.op === 'solver.closure');
    const check = () => outcomeOf(c.handle('a', 'tool.before', {tool: 'ctf_job_run', callID: `k${now}`, args: {}}));
    await c.handle('root', 'tool.execute', {tool: 'challenge.assign', args: {role: 'domain-solver', challenge: 'X'}});
    const dispatchAt = now;
    await c.handle('root', 'tool.before', {tool: 'task', callID: 'dispatch-a', args: {subagent_type: 'domain-solver', background: false}});
    const execution = (callID: string) => c.executionSnapshot().find(e => e.callID === callID)!;
    const first = execution('dispatch-a');
    expect(first).toMatchObject({state: 'starting', dispatchedAt: dispatchAt});
    // Startup delay past the threshold while still starting: nothing to observe, no closure.
    now = dispatchAt + TURN + 5000;
    expect(closures()).toHaveLength(0);
    await c.handle('a', 'chat.message', {agent: 'domain-solver'});
    expect(execution('dispatch-a')).toMatchObject({ref: first.ref, state: 'running'});
    expect(await check()).toMatch('solver closure');
    expect(closures()).toHaveLength(1);
    // The clock starts at dispatch, so the startup delay counts.
    expect(closures()[0]!.detail).toMatchObject({trigger: 'turn_wall_clock', execution: first.ref, turnElapsedMs: TURN + 5000, closureAfterTurnMs: TURN});

    // Hand back, then resume the same child by task_id: a new running execution with a fresh dispatchedAt and its own closure state.
    await c.handle('root', 'tool.after', {tool: 'task', callID: 'dispatch-a', metadata: {parentSessionId: 'root', sessionId: 'a'},
      output: '<task id="a" state="completed">\n<task_result>report</task_result>\n</task>'});
    expect(execution('dispatch-a').state).toBe('completed');
    now += 1000;
    const resumeAt = now;
    await c.handle('root', 'tool.before', {tool: 'task', callID: 'resume-1', args: {subagent_type: 'domain-solver', task_id: 'a'}});
    const second = execution('resume-1');
    expect(second).toMatchObject({state: 'running', childID: 'a', dispatchedAt: resumeAt});
    expect(second.ref).not.toBe(first.ref);
    now = resumeAt + TURN - 1;
    expect(await check()).toBe('allowed');
    now = resumeAt + TURN;
    expect(await check()).toMatch('solver closure');
    expect(closures()).toHaveLength(2);
    expect(closures()[1]!.detail).toMatchObject({trigger: 'turn_wall_clock', execution: second.ref, turnElapsedMs: TURN});
  });

  it('progress-ledger keeps only finite numeric turnElapsedMs / closureAfterTurnMs and drops synthetic strings, arrays and non-finite values', async () => {
    const f = setup();
    const start = now;
    f.dispatched('ex-sx', start);
    now = start + TURN + 7;
    await f.check('sx');
    const real = f.service.audit.find(r => r.op === 'solver.closure')!;
    const base = {t: 1, at: start, sessionID: 'sx', op: 'solver.closure', allow: true, role: 'domain-solver', challengeId: 'X'};
    const bad: unknown[] = [`${TURN}`, [TURN], [], null, true, false, NaN, Infinity, -Infinity, {v: TURN}, `${SECRET}`];
    const synthetic = bad.map((v, i) => ({...base, seq: 1000 + i, detail: {challengeId: 'X', execution: 'ex-syn', trigger: 'turn_wall_clock', turnElapsedMs: v, closureAfterTurnMs: v}}));
    const audit = [real, ...synthetic];
    // In-memory digest projection.
    const recent = (progressDigest(audit as never, {runId: 'A'}) as any).recent.filter((e: any) => e.op === 'solver.closure');
    expect(recent[0].facts).toMatchObject({trigger: 'turn_wall_clock', turnElapsedMs: TURN + 7, closureAfterTurnMs: TURN});
    // Written progress.jsonl.
    const lines = await writeLedger(f.root, 'ledger-turn', audit);
    expect(lines).toHaveLength(1 + bad.length);
    expect(lines[0].facts).toEqual({challengeId: 'X', execution: 'ex-sx', trigger: 'turn_wall_clock', turnElapsedMs: TURN + 7, closureAfterTurnMs: TURN});
    expect(lines[0].summary).toBe('solver closure: turn_wall_clock');
    for (const line of lines.slice(1)) {
      expect(line.facts).toEqual({challengeId: 'X', execution: 'ex-syn', trigger: 'turn_wall_clock'});
      expect(line.facts).not.toHaveProperty('turnElapsedMs');
      expect(line.facts).not.toHaveProperty('closureAfterTurnMs');
    }
    for (const event of recent.slice(1)) {
      expect(event.facts).not.toHaveProperty('turnElapsedMs');
      expect(event.facts).not.toHaveProperty('closureAfterTurnMs');
    }
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });
});

describe('V7-T1: shared timed-closure evaluation and closure-count parity', () => {
  const model = (f: ReturnType<typeof fixture>, session: string) => f.service.handle(session, 'model.call', {agent: 'domain-solver'}) as Promise<any>;
  const triggers = (f: ReturnType<typeof fixture>) => f.closures().map(r => (r.detail as any).trigger);
  // F-DUP-5: the ControlService counter and the ledger digest must report the same closuresSinceReview (missing signal = 0).
  const expectParity = (f: ReturnType<typeof fixture>, challenge: string, expected: number) => {
    expect(internalsOf(f.service).closuresSinceReview(challenge)).toBe(expected);
    expect(f.signal(challenge)?.closuresSinceReview ?? 0).toBe(expected);
  };

  it('keeps ControlService and ledger closuresSinceReview equal across turn_model_calls, a Critic note reset, and time_reserve', async () => {
    const f = fixture({solverClosureAfterModelCalls: 1, solverClosureReserveMs: 60000});
    bindSession(f.service, 'critic', 'recovery-critic', undefined, Date.now() + 30 * 60000);
    expectParity(f, 'X', 0);
    await model(f, 'sx');
    expect(triggers(f)).toEqual(['turn_model_calls']);
    expectParity(f, 'X', 1);
    await f.call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'synthetic scoped review', challenge: 'X', required_checks: ['synthetic check']});
    expectParity(f, 'X', 0);
    // time_reserve on Y is not counted by either side.
    f.service.bindings.get('sy')!.expiresAt = Date.now() + 30000;
    await expect(f.before('sy', 'job.run')).rejects.toThrow('solver closure');
    expect(triggers(f)).toEqual(['turn_model_calls', 'time_reserve']);
    expectParity(f, 'Y', 0);
  });

  it('with solverClosureAfterTurnMs set, an active time reserve at admit() is recorded as time_reserve and not counted by either side', async () => {
    const f = fixture({solverClosureAfterTurnMs: 600000, solverClosureAfterModelCalls: 1, solverClosureReserveMs: 60000});
    f.service.bindings.get('sx')!.expiresAt = Date.now() + 30000;
    await model(f, 'sx');
    expect(triggers(f)).toEqual(['time_reserve']);
    expectParity(f, 'X', 0);
  });

  it('records no solver.closure on model.call when no closure field is configured', async () => {
    const f = fixture();
    f.service.bindings.get('sx')!.expiresAt = Date.now() + 30000;
    expect(await model(f, 'sx')).toMatchObject({role: 'domain-solver'});
    expect(f.closures()).toHaveLength(0);
    expectParity(f, 'X', 0);
  });
});

// ---------------------------------------------------------------- V14-1B stagnation in registration order

/** Native dispatch path: `dispatch` registers the task call that names the child session, then the child's first message binds it. */
const stateFixture = ({ budget = {} as Partial<RunBudget>, url = null as string | null, ids = ['X'] as readonly string[] } = {}) =>
  createNativeFixture(temp, { runId: 'state', budget, url, ids });

describe('V14-1B stagnation is judged in registration order', () => {
  const budget = { solverStagnationThreshold: 3 };
  async function solving(extra: Partial<RunBudget> = {}) {
    const t = await holdingTarget(temp), f = stateFixture({ url: t.url, budget: { ...budget, ...extra } });
    await f.dispatch('s');
    const get = (path: string) => f.exec('s', 'http.request', { url: `${t.url}/${path}` });
    /** Registers now; the returned function lets it settle. */
    const hold = async (name: string) => {
      const work = get(`hold/${name}`);
      await t.arrived(name);
      return (body: string) => { t.release(name, body); return work; };
    };
    const closure = () => internalsOf(f.c).solverClosures.get(f.execution('s').ref);
    return { f, get, hold, closure, closures: () => f.ops('solver.closure') };
  }

  it('later settlements wait for an earlier call, and closure follows once when the gap is filled', async () => {
    const { get, hold, closure, closures } = await solving();
    const first = await hold('a');
    await get('same'); await get('same');
    expect(closures()).toHaveLength(0);
    expect(closure()).toMatchObject({ streak: 0, evaluatedUpTo: 0 });
    await first('same');
    expect(closures()).toMatchObject([{ detail: { trigger: 'stagnation', streak: 3, threshold: 3, tool: 'http.request' } }]);
    expect(closure()!.settledOutcomes.size).toBe(0);
  });

  it('a different result registered in between breaks the streak, whatever the settling order', async () => {
    const { get, hold, closure, closures } = await solving();
    await get('same');
    const middle = await hold('m');
    // By arrival this would be three identical results in a row.
    await get('same'); await get('same');
    expect(closures()).toHaveLength(0);
    await middle('other');
    expect(closures()).toHaveLength(0);
    expect(closure()).toMatchObject({ streak: 2, evaluatedUpTo: 4 });
    await get('same');
    expect(closures()).toHaveLength(1);
  });

  it('progress drops calls registered before it, in flight or buffered', async () => {
    const { f, get, hold, closure, closures } = await solving();
    const early = await hold('a');
    await get('same'); await get('same');
    expect(closure()!.settledOutcomes.size).toBe(2);
    await f.exec('s', 'recon.note', { slot: 'facts', text: 'synthetic observation' });
    expect(closure()).toMatchObject({ streak: 0, resetFloor: 3, evaluatedUpTo: 3 });
    expect(closure()!.settledOutcomes.size).toBe(0);
    await early('same');
    expect(closure()).toMatchObject({ streak: 0, evaluatedUpTo: 3 });
    await get('same'); await get('same');
    expect(closures()).toHaveLength(0);
    await get('same');
    expect(closures()).toHaveLength(1);
  });

  it('an unknown cleanup breaks the streak without blocking it; its late confirmation and a repeated settlement are ignored', async () => {
    const { f, get, hold, closure, closures } = await solving();
    await get('same'); await get('same');
    const lost = await hold('l');
    const resource = [...internalsOf(f.c).resources.values()].at(-1);
    internalsOf(f.c).settleResource(resource as never, 'cleanup_unknown');
    expect(closure()).toMatchObject({ streak: 0, evaluatedUpTo: 3 });
    await get('same');
    await lost('same');
    // The late confirmation still settles the resource itself.
    expect(resource).toMatchObject({ state: 'settled', outcomeRecorded: true });
    expect(closure()).toMatchObject({ streak: 1, evaluatedUpTo: 4 });
    internalsOf(f.c).settleResource(resource as never, 'completed');
    expect(closure()).toMatchObject({ streak: 1, evaluatedUpTo: 4 });
    await get('same');
    expect(closures()).toHaveLength(0);
    await get('same');
    expect(closures()).toHaveLength(1);
  });

  it('the end of the execution clears the buffer, and a resume starts at zero', async () => {
    const { f, get, hold, closure, closures } = await solving();
    const open = await hold('a');
    await get('same'); await get('same');
    const ended = closure();
    expect(ended!.settledOutcomes.size).toBe(2);
    await f.complete('s');
    expect(ended!.settledOutcomes.size).toBe(0);
    await open('same').catch(() => undefined);
    expect(ended).toMatchObject({ streak: 0, evaluatedUpTo: 0 });
    await f.dispatch('s', { resume: true });
    await get('same'); await get('same');
    expect(closures()).toHaveLength(0);
    expect(closure()).toMatchObject({ streak: 2, nextOutcomeOrder: 2 });
  });

  it('V22: a pending soft checkpoint neither hides nor renames a stagnation closure, and a denied tool costs no grace', async () => {
    const { f, get, closures } = await solving({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 5 });
    const model = () => f.c.handle('s', 'model.call', { agent: 'domain-solver', provider: 'p', model: 'm', requestKind: 'primary' });
    await model(); await model();
    expect(f.ops('solver.checkpoint')).toHaveLength(1);
    await get('same'); await get('same'); await get('same');
    expect(closures()).toMatchObject([{ detail: { trigger: 'stagnation' } }]);
    await expect(get('same')).rejects.toThrow('solver closure');
    await model();
    expect(closures()).toHaveLength(1);
    expect(f.ops('solver.checkpoint')).toHaveLength(1);
    expect(f.ops('solver.checkpoint.presented')).toHaveLength(0);
  });

  it('the bookkeeping never appears in the resource snapshot', async () => {
    const { f, get } = await solving();
    await get('same');
    for (const key of ['outcomeOrder', 'outcomeRecorded', 'hadCleanupUnknown', 'background']) expect(f.c.resourceSnapshot()[0]).not.toHaveProperty(key);
    expect(() => structuredClone(f.c.resourceSnapshot())).not.toThrow();
  });
});
