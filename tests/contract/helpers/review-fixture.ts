import { join } from 'node:path';
import type { ControlService } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import { bindWorking, createStubService, createToolCaller, materialsIn, sharedChallenges } from './bound-service.js';
import { parseContext as body } from './control-service-harness.js';
import type { TempCleanup } from './temp-cleanup.js';

/** Two-challenge role-review ControlService fixture shared by the review closure and invalidation test files. */
export const SECRET = 'synthetic-control-secret-0123456789';
export const RUN_SECRET = 'synthetic-run-redaction-9876543210';
const ROLES: Record<string, [string, string]> = {recon: ['recon', 'X'], 'solver-a': ['domain-solver', 'X'], 'recon-y': ['recon', 'Y'], 'solver-y': ['domain-solver', 'Y']};

export function createReviewFixture(temp: TempCleanup, extra: Record<string, unknown> = {}, xTarget: unknown = null) {
  const root = temp.tempDir('role-review-'), materials = materialsIn(root);
  const store = new ExperienceStore(join(root, 'experience.sqlite'), [SECRET]);
  // 依註冊反序先停服務，再關閉資料庫，斷言失敗也要清理。
  temp.register(() => store.close());
  const service = createStubService(root, {experienceStore: store, expiresAt: Date.now() + 30 * 60000 + 30000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3}, redactions: [RUN_SECRET],
    challenges: [{id: 'X', title: null, target: xTarget as never, reachability: null, materials: [], materialsDir: materials}, ...sharedChallenges(materials, ['Y'])], ...extra});
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, [role, challenge]] of Object.entries(ROLES)) bindWorking(service, id, role, challenge);
  bindWorking(service, 'critic', 'recovery-critic');
  const {call} = createToolCaller(service);
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  const criticNote = (args: Record<string, unknown>) => call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'synthetic review', ...args});
  const publishFile = async (session: string, name: string) => {
    await call(session, 'workspace.write', {path: `work/${name}.txt`, content: `synthetic observation ${name}`});
    return (await call(session, 'artifact.publish', {source: 'file', path: `work/${name}.txt`})).ref as string;
  };
  return {root, store, service, call, note, criticNote, publishFile};
}
export const view = async (service: ControlService, session: string) => {
  const projection = await service.handle(session, 'context.prepare', {placement: 'compacting'}) as any;
  return {projection, payload: body(projection.text)};
};
export const SCOPE = 'synthetic tested scope';
export const refutation = (text: string, refs: string[] = []) => ({slot: 'refuted', text, scope: SCOPE, ...(refs.length ? {evidence_refs: refs} : {}),
  premises: refs.length ? [{statement: `tested ${text}`, status: 'tested', refs}] : [{statement: `assumed ${text}`, status: 'assumed', refs: []}]});
