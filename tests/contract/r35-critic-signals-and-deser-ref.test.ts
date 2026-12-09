import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {createCtfAgentHooks} from '../../apps/opencode-plugin/src/index.js';

// r35 (B-level observability): hand-back decisionFacts surfaces positive closuresSinceReview and
// unreviewedRefutations for the execution's challenge, and the plugin decisionLine renders them
// as numbers-only facts (omitted when 0 or when workbook is disabled).
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });

function fixture({workbook = true, ids = ['X', 'Y'] as readonly string[]} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'r35-')); cleanups.push(() => rmSync(root, {recursive: true, force: true}));
  const materials = join(root, 'workspace/materials'); mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite')); cleanups.push(() => store.close());
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({
    client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    context: {workbook} as never, expiresAt: Date.now() + 30 * 60000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000},
    challenges: ids.map(id => ({id, title: null, target: null, reachability: null, materials: [], materialsDir: materials}))
  });
  cleanups.push(() => service.stopAll('test'));
  service.bindRoot('root');
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  for (const id of ids) {
    const solver = `solver-${id}`;
    service.bindings.set(solver, {sessionID: solver, role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: id});
    (service as any).executions.set(`ex-${solver}`, {ref: `ex-${solver}`, childID: solver, role: 'domain-solver', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: {status: 'conflict'}});
  }
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) =>
    service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const recordClosure = (challenge: string, trigger: 'turn_model_calls' | 'stagnation' | 'time_reserve') =>
    (service as any).record(`solver-${challenge}`, 'solver.closure', true, undefined, {challengeId: challenge, execution: `ex-solver-${challenge}`, trigger});
  const facts = (challenge = 'X') => (service as any).decisionFacts((service as any).executions.get(`ex-solver-${challenge}`));
  return {service, call, recordClosure, facts};
}

describe('r35: hand-back decisionFacts Critic signals', () => {
  it('counts non-time_reserve closures per challenge and resets after an applicable Critic note or proposed candidate', async () => {
    const {call, recordClosure, facts} = fixture();
    expect(facts('X')).not.toHaveProperty('closuresSinceReview');
    expect(facts('X')).not.toHaveProperty('unreviewedRefutations');

    recordClosure('X', 'turn_model_calls');
    expect(facts('X')).toMatchObject({closuresSinceReview: 1});
    expect(facts('Y')).not.toHaveProperty('closuresSinceReview');

    // time_reserve closures are excluded from exploration closure counts.
    recordClosure('X', 'time_reserve');
    expect(facts('X')).toMatchObject({closuresSinceReview: 1});

    recordClosure('X', 'stagnation');
    expect(facts('X')).toMatchObject({closuresSinceReview: 2});

    // A Critic note scoped to Y does not reset X.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'review Y only', challenge: 'Y'});
    expect(facts('X')).toMatchObject({closuresSinceReview: 2});

    // A Critic note scoped to X resets X's count and omits the key.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'review X', challenge: 'X', required_checks: ['check A']});
    expect(facts('X')).not.toHaveProperty('closuresSinceReview');

    // Subsequent closure counts again and resets when a proposed candidate entry is recorded.
    recordClosure('X', 'turn_model_calls');
    expect(facts('X')).toMatchObject({closuresSinceReview: 1});
    await call('solver-X', 'recon.note', {slot: 'candidate', text: 'synthetic candidate on X', status: 'proposed'});
    expect(facts('X')).not.toHaveProperty('closuresSinceReview');
  });

  it('tracks unreviewedRefutations per challenge and omits when reviewed or when workbook is disabled', async () => {
    const {call, facts} = fixture();
    const q = await call('solver-X', 'recon.note', {slot: 'questions', text: 'open question for synthetic premise'});
    const premises = [{statement: 'synthetic premise', status: 'assumed', refs: []}];
    const r1 = await call('solver-X', 'recon.note', {slot: 'refuted', text: 'route A ruled out', scope: 'local check', premises, related_ids: [q.id]});
    const r2 = await call('solver-X', 'recon.note', {slot: 'hypotheses', text: 'route B ruled out', status: 'refuted', scope: 'local check', premises, related_ids: [q.id]});
    expect(facts('X')).toMatchObject({unreviewedRefutations: 2});
    expect(facts('Y')).not.toHaveProperty('unreviewedRefutations');

    // Partial review leaves 1 unreviewed refutation.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'checked first', challenge: 'X', reviewed_ids: [r1.id]});
    expect(facts('X')).toMatchObject({unreviewedRefutations: 1});

    // Reviewing the second clears unreviewedRefutations and omits the key.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'checked second', challenge: 'X', reviewed_ids: [r2.id], required_checks: ['next check']});
    expect(facts('X')).not.toHaveProperty('unreviewedRefutations');

    // Workbook disabled: unreviewedRefutations is never emitted.
    const disabled = fixture({workbook: false});
    expect(disabled.facts('X')).not.toHaveProperty('unreviewedRefutations');
  });

  it('plugin decisionLine renders closures_since_review and unreviewed_refutations only when positive', async () => {
    const fact = {role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated'};
    const base = {remainingMs: 760000, turnMs: 785000, dispatches: {'domain-solver': 2}, packaged: false};
    const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×2, packaged=no';
    const cases = [
      [{...base, remainingJobs: 20, closuresSinceReview: 2, unreviewedRefutations: 3}, `${line}, jobs_left=20, closures_since_review=2, unreviewed_refutations=3`],
      [{...base, closuresSinceReview: 1}, `${line}, closures_since_review=1`],
      [{...base, unreviewedRefutations: 1}, `${line}, unreviewed_refutations=1`],
      [{...base, closuresSinceReview: 0, unreviewedRefutations: 0}, line],
      [base, line],
    ] as const;
    for (const [decisionFacts, expected] of cases) {
      const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({result: body.operation === 'chat.message' ? {completionDisplays: [{ref: 'ref', ...fact, decisionFacts}]} : {syncDisplay: {callID: 'call', ...fact, decisionFacts}}}), {status: 200});
      });
      try {
        const h = createCtfAgentHooks({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: []});
        const output: any = {message: {id: 'notice'}, parts: []};
        await h['chat.message']!({sessionID: 'root', messageID: 'notice'} as never, output);
        expect(output.parts[0].text.endsWith('\n' + expected)).toBe(true);
        const after = {title: 'native', output: 'native', metadata: {}};
        await h['tool.execute.after']!({tool: 'task', sessionID: 'root', callID: 'call', args: {}} as never, after);
        expect(after.output.endsWith('\n' + expected)).toBe(true);
      } finally { mocked.mockRestore(); }
    }
  });
});
