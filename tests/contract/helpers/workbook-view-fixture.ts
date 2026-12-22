import { coordinatorView } from '../../../apps/launcher/src/workbook.js';
import { bindWorking, createStubService, createToolCaller, materialsIn, sharedChallenges, storeIn } from './bound-service.js';
import type { TempCleanup } from './temp-cleanup.js';

/**
 * r22 workbook view fixture (Critic view and refutation-scope warnings): challenges X and Y sharing one materials
 * directory, Recon and Domain Solver sessions bound directly with running executions on each, and a `critic` session.
 * `views` renders the Coordinator / Critic view from the store rows. Per case on the caller's `temp`; nothing asserts.
 */
const VIEW_ROLES: Record<string, [string, string]> = {recon: ['recon', 'X'], 'solver-x': ['domain-solver', 'X'], 'recon-y': ['recon', 'Y'], 'solver-y': ['domain-solver', 'Y']};
const HOST = {submission: null, packages: [], completions: [], executions: {}};

export function createWorkbookViewFixture(temp: TempCleanup) {
  const root = temp.tempDir('r22-'), materials = materialsIn(root);
  const store = storeIn(temp, root);
  const service = createStubService(root, {experienceStore: store, expiresAt: Date.now() + 30 * 60000 + 30000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3}, challenges: sharedChallenges(materials)});
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, [role, challenge]] of Object.entries(VIEW_ROLES)) bindWorking(service, id, role, challenge);
  bindWorking(service, 'critic', 'recovery-critic');
  const {call} = createToolCaller(service);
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
