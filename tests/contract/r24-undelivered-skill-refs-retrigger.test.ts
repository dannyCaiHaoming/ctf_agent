import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';

// r24 (role-review design §3.7, extending §3.5/§3.6): challenge.assign undelivered_skill_refs is the per-challenge set difference of installed
// reference files minus presented `skill/ref.md` keys, re-triggered after the first visible workbook entry and after an applicable Critic note or
// Coordinator redirect. Synthetic skills, synthetic audit records and offline services only.
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });

const ALL = ['a-only', 'shared — Note A.', 'shared — Note B.'];

function fixture(ids: readonly string[] = ['X', 'Y']) {
  const root = mkdtempSync(join(tmpdir(), 'r24-')); cleanups.push(() => rmSync(root, {recursive: true, force: true}));
  const skillRoot = join(root, 'skills');
  for (const [skill, refs] of [['skill-a', [['a-only', ''], ['shared', 'Note A.']]], ['skill-b', [['shared', 'Note B.']]]] as const) {
    mkdirSync(join(skillRoot, skill, 'references'), {recursive: true});
    writeFileSync(join(skillRoot, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: Synthetic method skill. Second sentence.\n---\nbody\n`);
    for (const [ref, note] of refs) writeFileSync(join(skillRoot, skill, 'references', `${ref}.md`), note ? `---\ndescription: ${note}\n---\n# ${ref}\n` : `# ${ref}\nplain body\n`);
  }
  const materials = join(root, 'workspace/materials'); mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite')); cleanups.push(() => store.close());
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot, context: {} as never,
    expiresAt: Date.now() + 30 * 60000, budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3},
    challenges: ids.map(id => ({id, title: null, target: null, reachability: null, materials: [], materialsDir: materials}))});
  cleanups.push(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const id of ids) {
    const recon = `recon-${id}`;
    service.bindings.set(recon, {sessionID: recon, role: 'recon', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: id});
    (service as any).executions.set(`ex-${recon}`, {ref: `ex-${recon}`, childID: recon, role: 'recon', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (challenge: string, text = `synthetic fact on ${challenge}`) => call(`recon-${challenge}`, 'recon.note', {slot: 'facts', text});
  const directNote = (challenge: string) => store.note({run: 'A', challenge, session: `recon-${challenge}`, role: 'recon', call: `d${++n}`, message: `m${n}`}, {slot: 'facts', text: 'direct synthetic fact'}, () => true);
  const assign = async (challenge: string, role = 'domain-solver') => { await call('root', 'challenge.unassign', {role}); return call('root', 'challenge.assign', {role, challenge}); };
  const refs = async (challenge: string) => (await assign(challenge)).undelivered_skill_refs as string[] | undefined;
  const record = (session: string, op: string, detail: Record<string, unknown>) => (service as any).record(session, op, true, undefined, detail);
  /** A synthetic presented projection audit record carrying a skill_references summary. */
  const present = (challenge: string, skillReferences: Record<string, unknown>) => record(`recon-${challenge}`, 'context.presented', {challenge, delivery: 'model_request', skill_references: skillReferences});
  const presentFiles = (challenge: string, ...files: string[]) => present(challenge, {count: files.length, files});
  let extra = 0;
  /** Presents a fresh synthetic key that is not an installed reference: advances delivery without touching the installed difference. */
  const presentFresh = (challenge: string) => presentFiles(challenge, `synthetic/extra-${++extra}.md`);
  const critic = (args: Record<string, unknown> = {}) => call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'synthetic review', ...args});
  const redirect = (args: Record<string, unknown> = {}) => call('root', 'progress.note', {stage: 'strategy', route: 'redirect', summary: 'synthetic redirect', ...args});
  return {service, store, call, note, directNote, assign, refs, record, present, presentFiles, presentFresh, critic, redirect};
}

describe('r24 §1: file identity and capacity edges', () => {
  it('keys deliveries by skill/ref.md, so the same base name in another Skill stays undelivered', async () => {
    const {note, refs, presentFiles, critic} = fixture();
    await note('X');
    expect(await refs('X')).toEqual(ALL);
    presentFiles('X', 'skill-a/shared.md');
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['a-only', 'shared — Note B.']);
  });

  it('a zero-file block (first file over the cap) or a repeated key never advances delivery; one new file stops the hint', async () => {
    const {note, refs, present, presentFiles, critic} = fixture();
    await note('X');
    present('X', {count: 0, bytes: 0, files: [], remaining: ['skill-a/a-only.md']});
    expect(await refs('X')).toEqual(ALL);
    presentFiles('X', 'skill-a/a-only.md');
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
    presentFiles('X', 'skill-a/a-only.md');
    present('X', {count: 0, files: []});
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
    presentFiles('X', 'skill-a/a-only.md', 'skill-b/shared.md');
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['shared — Note A.']);
  });

  it('a legacy block without files counts as a delivery of unknown files: no re-trigger without a pivot, re-trigger after one', async () => {
    const {note, refs, present, critic} = fixture();
    await note('X');
    present('X', {count: 1});
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(ALL);
    present('X', {count: 1});
    expect(await refs('X')).toBeUndefined();
  });

  it('a real presented projection records skill/ref.md keys and drives the difference; prepared but not presented does not', async () => {
    const {service, note, refs, critic} = fixture();
    await note('X');
    (service as any).recordCompletedSkill(service.bindings.get('recon-X'), 'skill-a');
    const prepared = await service.handle('recon-X', 'context.prepare', {messageID: 'p1', placement: 'chat.message'}) as any;
    expect(prepared.text).toContain('skill_references');
    expect(await refs('X')).toEqual(ALL);
    await service.handle('recon-X', 'model.call', {agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'p1', contextDeliveries: [{version: prepared.version, placement: 'chat.message', messageID: 'p1'}]});
    const presented = service.audit.filter(a => a.op === 'context.presented' && (a.detail as any).skill_references).map(a => (a.detail as any).skill_references.files);
    expect(presented).toEqual([['skill-a/a-only.md', 'skill-a/shared.md']]);
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['shared — Note B.']);
  });
});

describe('r24 §2: workbook age from three write paths', () => {
  it('host recon.note: a delivery before the first workbook entry re-triggers with the remaining difference; a newer file stops it', async () => {
    const {note, refs, presentFiles} = fixture();
    presentFiles('X', 'skill-a/a-only.md');
    expect(await refs('X')).toBeUndefined();
    await note('X');
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
    presentFiles('X', 'skill-b/shared.md');
    expect(await refs('X')).toBeUndefined();
  });

  it('direct store writes leave no visible workbook entry: an earlier delivery is not read as (b); (a) and (c) still apply', async () => {
    const {directNote, refs, presentFiles, critic} = fixture();
    directNote('Y');
    expect(await refs('Y')).toEqual(ALL);
    presentFiles('X', 'skill-a/a-only.md');
    directNote('X');
    expect(await refs('X')).toBeUndefined();
    await critic({challenge: 'X'});
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
  });

  it('mixed: the first visible workbook.entry dates the workbook even after a direct store write', async () => {
    const {note, directNote, refs, presentFiles} = fixture();
    directNote('X');
    presentFiles('X', 'skill-a/a-only.md');
    expect(await refs('X')).toBeUndefined();
    await note('X');
    expect(await refs('X')).toEqual(['shared — Note A.', 'shared — Note B.']);
    presentFiles('X', 'skill-a/shared.md');
    await note('X', 'second visible fact');
    expect(await refs('X')).toBeUndefined();
  });
});

describe('r24 §3: per-challenge attribution and an invalid null challenge', () => {
  it('Critic notes re-trigger their named challenge only (continue or redirect); an unnamed Critic note re-triggers both', async () => {
    const {note, refs, presentFresh, critic} = fixture();
    await note('X'); await note('Y');
    presentFresh('X'); presentFresh('Y');
    expect([await refs('X'), await refs('Y')]).toEqual([undefined, undefined]);
    await critic({challenge: 'X'});
    expect([await refs('X'), await refs('Y')]).toEqual([ALL, undefined]);
    presentFresh('X');
    await critic({challenge: 'Y', route: 'redirect'});
    expect([await refs('X'), await refs('Y')]).toEqual([undefined, ALL]);
    presentFresh('Y');
    await critic();
    expect([await refs('X'), await refs('Y')]).toEqual([ALL, ALL]);
  });

  it('Coordinator redirect: named re-triggers that challenge; unnamed applies only in a single-challenge run', async () => {
    const two = fixture();
    await two.note('X'); await two.note('Y');
    two.presentFresh('X'); two.presentFresh('Y');
    await two.redirect({challenge: 'X'});
    expect([await two.refs('X'), await two.refs('Y')]).toEqual([ALL, undefined]);
    two.presentFresh('X');
    await two.redirect();
    expect([await two.refs('X'), await two.refs('Y')]).toEqual([undefined, undefined]);
    // A continue route from the Coordinator is not a pivot.
    await two.call('root', 'progress.note', {stage: 'strategy', route: 'continue', summary: 'synthetic continue', challenge: 'Y'});
    expect(await two.refs('Y')).toBeUndefined();

    const one = fixture(['X']);
    await one.note('X');
    one.presentFresh('X');
    expect(await one.refs('X')).toBeUndefined();
    await one.redirect();
    expect(await one.refs('X')).toEqual(ALL);
  });

  it('a legacy record with challenge: null is never a wildcard, for Critic notes or Coordinator redirects, single or multi challenge', async () => {
    for (const ids of [['X', 'Y'], ['X']]) {
      const f = fixture(ids);
      for (const id of ids) { await f.note(id); f.presentFresh(id); }
      f.record('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'legacy', challenge: null});
      f.record('root', 'progress.note', {stage: 'strategy', route: 'redirect', summary: 'legacy', challenge: null});
      for (const id of ids) expect(await f.refs(id)).toBeUndefined();
    }
  });
});

describe('r24 §4: commit and fault tolerance', () => {
  it('a failed installed-skill read still commits the assign and folds into no hint', async () => {
    const {service, note, assign} = fixture();
    await note('X');
    vi.spyOn(service as any, 'getInstalledSkills').mockRejectedValue(new Error('synthetic unreadable skill root'));
    expect(await assign('X')).toEqual({challenge: 'X'});
    expect((service as any).declarations.get('root')?.get('domain-solver')).toBe('X');
    expect(service.audit.filter(a => a.op === 'assign' && a.allow).at(-1)?.detail).toMatchObject({role: 'domain-solver', challenge: 'X'});
  });

  it('once every installed file was presented, a Critic note adds no hint, while a Coordinator redirect resets deliveredFiles for that challenge only', async () => {
    const {note, assign, presentFiles, critic, redirect} = fixture();
    await note('X');
    await note('Y');
    presentFiles('X', 'skill-a/a-only.md', 'skill-a/shared.md', 'skill-b/shared.md');
    presentFiles('Y', 'skill-a/a-only.md', 'skill-a/shared.md', 'skill-b/shared.md');
    await critic({challenge: 'X'});
    expect(await assign('X')).toEqual({challenge: 'X'});
    await redirect({challenge: 'X'});
    expect(await assign('X')).toEqual({challenge: 'X', undelivered_skill_refs: ALL});
    expect(await assign('Y')).toEqual({challenge: 'Y'});
    presentFiles('X', 'skill-a/a-only.md');
    expect(await assign('X')).toEqual({challenge: 'X'});
  });

  it('other roles never carry the hint', async () => {
    const {note, assign} = fixture();
    await note('X');
    expect(await assign('X', 'recon')).toEqual({challenge: 'X'});
  });
});
