import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ControlService } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import { coordinatorView } from '../../../apps/launcher/src/workbook.js';
import type { TempCleanup } from './temp-cleanup.js';

/**
 * r22 workbook view fixture (Critic view and refutation-scope warnings): challenges X and Y sharing one materials
 * directory, Recon and Domain Solver sessions bound directly with running executions on each, and a `critic` session.
 * `views` renders the Coordinator / Critic view from the store rows. Per case on the caller's `temp`; nothing asserts.
 */
const VIEW_ROLES: Record<string, [string, string]> = {recon: ['recon', 'X'], 'solver-x': ['domain-solver', 'X'], 'recon-y': ['recon', 'Y'], 'solver-y': ['domain-solver', 'Y']};
const HOST = {submission: null, packages: [], completions: [], executions: {}};

export function createWorkbookViewFixture(temp: TempCleanup) {
  const root = temp.tempDir('r22-'), materials = join(root, 'workspace/X/materials');
  mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  temp.register(() => store.close());
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * 60000 + 30000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3},
    challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}, {id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]});
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, [role, challenge]] of Object.entries(VIEW_ROLES)) {
    service.bindings.set(id, {sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: challenge});
    (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  const publishFile = async (session: string, name: string) => {
    await call(session, 'workspace.write', {path: `work/${name}.txt`, content: `synthetic observation ${name}`});
    return (await call(session, 'artifact.publish', {source: 'file', path: `work/${name}.txt`})).ref as string;
  };
  const close = async (session: string, text: string, i: number) => {
    const q = await note(session, {slot: 'questions', text: `question to close ${i}`});
    return (await note(session, {slot: 'questions', text, status: i % 2 ? 'answered' : 'dropped', supersedes: q.id})).id as number;
  };
  const views = (role: 'coordinator' | 'recovery-critic', ids = ['X', 'Y'], maxChars?: number) =>
    coordinatorView(ids.map(id => ({id, rows: store.allRecords('A', id), host: HOST as never})).filter(c => c.rows.length), 30, (t: string) => t, maxChars, role);
  return {store, service, call, note, publishFile, close, views};
}

/** One tested premise of 60 characters with the given evidence ref. */
export const testedPremises = (ref: string, i = 0) => [{statement: `tested premise ${i} `.padEnd(60, 'p'), status: 'tested', refs: [ref]}];
