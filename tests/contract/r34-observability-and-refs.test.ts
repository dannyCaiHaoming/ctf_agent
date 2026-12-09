import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {createCtfAgentHooks} from '../../apps/opencode-plugin/src/index.js';

// r34 (B-level observability): the run-wide job.run quota is visible in the child state budget, progress.read and hand-back decision facts when
// `budget.maxToolJobs` is configured, and progress.read carries the same per-challenge undelivered reference hint as challenge.assign.
// Synthetic skills, synthetic audit records, local no-op jobs and offline services only.
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });

const ALL = ['a-only', 'shared — Note A.', 'shared — Note B.'];
const HEADER = '[CTF investigation context]\n';

function fixture({maxToolJobs = 3 as number | null, context = {} as Record<string, unknown>, ids = ['X', 'Y'] as readonly string[]} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'r34-')); cleanups.push(() => rmSync(root, {recursive: true, force: true}));
  const skillRoot = join(root, 'skills');
  for (const [skill, refs] of [['skill-a', [['a-only', ''], ['shared', 'Note A.']]], ['skill-b', [['shared', 'Note B.']]]] as const) {
    mkdirSync(join(skillRoot, skill, 'references'), {recursive: true});
    writeFileSync(join(skillRoot, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: Synthetic method skill. Second sentence.\n---\nbody\n`);
    for (const [ref, note] of refs) writeFileSync(join(skillRoot, skill, 'references', `${ref}.md`), note ? `---\ndescription: ${note}\n---\n# ${ref}\n` : `# ${ref}\nplain body\n`);
  }
  const materials = join(root, 'workspace/materials'); mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite')); cleanups.push(() => store.close());
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot, context: context as never,
    expiresAt: Date.now() + 30 * 60000, budget: {maxModelCalls: 50, maxObservableTokens: 10000, ...(maxToolJobs === null ? {} : {maxToolJobs})},
    challenges: ids.map(id => ({id, title: null, target: null, reachability: null, materials: [], materialsDir: materials}))});
  cleanups.push(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const id of ids) {
    const recon = `recon-${id}`;
    service.bindings.set(recon, {sessionID: recon, role: 'recon', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: id});
    (service as any).executions.set(`ex-${recon}`, {ref: `ex-${recon}`, childID: recon, role: 'recon', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: {status: 'conflict'}});
  }
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (challenge: string) => call(`recon-${challenge}`, 'recon.note', {slot: 'facts', text: `synthetic fact on ${challenge}`});
  const job = (challenge = 'X') => call(`recon-${challenge}`, 'job.run', {argv: [process.execPath, '-e', ''], timeout_ms: 5000});
  const budget = async (challenge = 'X') => {
    const text = (await service.handle(`recon-${challenge}`, 'context.prepare', {messageID: `p${++n}`, placement: 'chat.message'}) as any).text as string;
    expect(text.startsWith(HEADER)).toBe(true);
    return JSON.parse(text.slice(HEADER.length)).state.budget;
  };
  const progress = () => call('root', 'progress.read', {});
  const presentFiles = (challenge: string, ...files: string[]) => (service as any).record(`recon-${challenge}`, 'context.presented', true, undefined,
    {challenge, delivery: 'model_request', skill_references: {count: files.length, files}});
  const facts = (challenge = 'X') => (service as any).decisionFacts((service as any).executions.get(`ex-recon-${challenge}`));
  return {service, call, note, job, budget, progress, presentFiles, facts};
}

describe('r34 P1: job.run quota visibility', () => {
  it('state.budget carries admitted/max/remaining jobs when maxToolJobs is set and follows job.run admissions', async () => {
    const {job, budget} = fixture();
    expect(await budget()).toMatchObject({admitted_jobs: 0, max_tool_jobs: 3, remaining_jobs: 3});
    await job();
    expect(await budget()).toMatchObject({admitted_jobs: 1, max_tool_jobs: 3, remaining_jobs: 2});
    // Run-wide: another challenge's admission is counted too.
    await job('Y');
    expect(await budget('X')).toMatchObject({admitted_jobs: 2, remaining_jobs: 1});
    await job();
    expect(await budget()).toMatchObject({admitted_jobs: 3, remaining_jobs: 0});
    // Refusal semantics unchanged; a refused call does not consume and the count never goes negative.
    await expect(job()).rejects.toThrow(/job limit.*remainingJobs=0/);
    expect(await budget()).toMatchObject({admitted_jobs: 3, max_tool_jobs: 3, remaining_jobs: 0});
  });

  it('state.budget omits the job keys when maxToolJobs is unset', async () => {
    const {job, budget} = fixture({maxToolJobs: null});
    await job();
    const b = await budget();
    expect(b).toHaveProperty('admitted_model_calls');
    for (const k of ['admitted_jobs', 'max_tool_jobs', 'remaining_jobs']) expect(b).not.toHaveProperty(k);
  });

  it('progress.read completion.budget carries admittedJobs/maxToolJobs/remainingJobs when set and omits them when unset', async () => {
    const set = fixture();
    expect((await set.progress()).completion.budget).toMatchObject({admittedJobs: 0, maxToolJobs: 3, remainingJobs: 3});
    await set.job();
    expect((await set.progress()).completion.budget).toMatchObject({admittedJobs: 1, maxToolJobs: 3, remainingJobs: 2, maxModelCalls: 50});
    const unset = fixture({maxToolJobs: null});
    await unset.job();
    const b = (await unset.progress()).completion.budget;
    expect(b).toHaveProperty('maxModelCalls', 50);
    for (const k of ['admittedJobs', 'maxToolJobs', 'remainingJobs']) expect(b).not.toHaveProperty(k);
  });

  it('decisionFacts carries remainingJobs when set and omits it when unset', async () => {
    const set = fixture();
    expect(set.facts()).toMatchObject({remainingJobs: 3});
    await set.job(); await set.job('Y');
    expect(set.facts()).toMatchObject({remainingJobs: 1});
    await set.job();
    expect(set.facts()).toMatchObject({remainingJobs: 0});
    const unset = fixture({maxToolJobs: null});
    await unset.job();
    expect(unset.facts()).not.toHaveProperty('remainingJobs');
    expect(Object.keys(unset.facts()).sort()).toEqual(['dispatches', 'packaged', 'remainingMs', 'turnMs']);
  });

  it('plugin decisionLine appends jobs_left=N only when remainingJobs is a number', async () => {
    const fact = {role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated'};
    const base = {remainingMs: 760000, turnMs: 785000, dispatches: {'domain-solver': 4}, packaged: false};
    const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×4, packaged=no';
    for (const [decisionFacts, expected] of [[{...base, remainingJobs: 7}, `${line}, jobs_left=7`], [{...base, remainingJobs: 0}, `${line}, jobs_left=0`], [base, line]] as const) {
      const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({result: body.operation === 'chat.message' ? {completionDisplays: [{ref: 'ref', ...fact, decisionFacts}]} : {syncDisplay: {callID: 'call', ...fact, decisionFacts}}}), {status: 200});
      });
      try {
        const h = createCtfAgentHooks({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: []});
        const output: any = {message: {id: 'notice'}, parts: []};
        await h['chat.message']!({sessionID: 'root', messageID: 'notice'} as never, output);
        const text: string = output.parts[0].text;
        expect(text.endsWith('\n' + expected)).toBe(true);
        expect(text).not.toContain('remainingJobs');
        const after = {title: 'native', output: 'native', metadata: {}};
        await h['tool.execute.after']!({sessionID: 'root', tool: 'task', callID: 'call', args: {}}, after);
        expect(after.output.endsWith('\n' + expected)).toBe(true);
      } finally { mocked.mockRestore(); }
    }
  });
});

describe('r34 P2: progress.read undeliveredSkillRefs', () => {
  it('lists undelivered references per challenge once workbook entries exist, and clears once a presented projection delivers them', async () => {
    const {note, progress, presentFiles} = fixture();
    expect(await progress()).not.toHaveProperty('undeliveredSkillRefs');
    await note('X');
    expect((await progress()).undeliveredSkillRefs).toEqual({X: ALL});
    await note('Y');
    expect((await progress()).undeliveredSkillRefs).toEqual({X: ALL, Y: ALL});
    presentFiles('X', 'skill-a/a-only.md');
    expect((await progress()).undeliveredSkillRefs).toEqual({Y: ALL});
    presentFiles('Y', 'skill-a/a-only.md', 'skill-a/shared.md', 'skill-b/shared.md');
    expect(await progress()).not.toHaveProperty('undeliveredSkillRefs');
  });

  it('matches the challenge.assign hint for the same challenge, and leaves challenge.assign unchanged', async () => {
    const {note, call, progress, presentFiles} = fixture();
    const assign = async (challenge: string) => { await call('root', 'challenge.unassign', {role: 'domain-solver'}); return call('root', 'challenge.assign', {role: 'domain-solver', challenge}); };
    await note('X');
    presentFiles('X', 'skill-a/shared.md');
    // A delivery after the first workbook entry suppresses both hints until a pivot.
    expect(await progress()).not.toHaveProperty('undeliveredSkillRefs');
    expect((await assign('X')).undelivered_skill_refs).toBeUndefined();
    await call('root', 'progress.note', {stage: 'strategy', route: 'redirect', summary: 'synthetic redirect', challenge: 'X'});
    const assigned = (await assign('X')).undelivered_skill_refs;
    expect(assigned).toEqual(ALL);
    expect((await progress()).undeliveredSkillRefs).toEqual({X: assigned});
  });

  it('omits the field when skillReferences is off, even with workbook entries and nothing delivered', async () => {
    const {note, progress} = fixture({context: {skillReferences: false}});
    await note('X');
    expect(await progress()).not.toHaveProperty('undeliveredSkillRefs');
  });
});
