import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ControlService } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import type { TempCleanup } from './temp-cleanup.js';
import { parseContext, prepareContext } from './control-service-harness.js';

/**
 * Workbook ControlService fixture shared by workbook.test.ts and workbook-provenance-and-evidence.test.ts (V17-P4).
 * Built per call on the caller's per-case `TempCleanup`; nothing here asserts. Tests may close the store themselves,
 * so cleanup closes it only while it is still open.
 */
export const WORKBOOK_SECRET = 'synthetic-control-secret-0123456789';
export const WORKBOOK_RUN_SECRET = 'synthetic-run-redaction-9876543210';
const ROLES: Record<string, string> = { recon: 'recon', 'solver-a': 'domain-solver', 'solver-b': 'domain-solver', engineer: 'engineer', verifier: 'verifier' };

/** An experience store with the workbook control secret, closed by cleanup unless the test already closed it. */
export function openWorkbookStore(cleanup: TempCleanup, path: string): ExperienceStore {
  const store = new ExperienceStore(path, [WORKBOOK_SECRET]);
  cleanup.register(() => { if (store.db.isOpen) store.close(); });
  return store;
}

/**
 * Challenges X and Y, run redaction `WORKBOOK_RUN_SECRET`, Recon / two Domain Solvers / Engineer / Verifier bound to X with
 * running executions, and a Recon session bound to Y without one; `note` calls `recon.note` with numbered call ids.
 */
export function createWorkbookFixture(cleanup: TempCleanup) {
  const root = cleanup.tempDir('workbook-'), materials = join(root, 'workspace/X/materials');
  mkdirSync(materials, { recursive: true });
  const store = openWorkbookStore(cleanup, join(root, 'experience.sqlite'));
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  // Half a minute off a whole minute: remaining_min (part of the Coordinator view version) cannot change during a test.
  const service = new ControlService({ client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * 60000 + 30000,
    budget: { maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3 }, redactions: [WORKBOOK_RUN_SECRET],
    challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials }, { id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials }] });
  service.bindRoot('root');
  for (const [id, role] of Object.entries(ROLES)) {
    service.bindings.set(id, { sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'X' });
    (service as any).executions.set(`ex-${id}`, { ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: 'X', delivered: true, source: { status: 'conflict' } });
  }
  service.bindings.set('recon-y', { sessionID: 'recon-y', role: 'recon', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'Y' });
  let n = 0;
  const note = (session: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', { tool: 'recon.note', callID: `n${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  return { root, store, service, note };
}

/** The Coordinator's workbook projection; `payload` is absent when the projection has no text. */
export const coordinatorView = async (service: ControlService, input: Record<string, unknown> = { messageID: 'cu1', placement: 'chat.message' }) => {
  const projection = await prepareContext(service, 'root', input);
  return { projection, payload: projection.text ? parseContext(projection.text) : undefined };
};

/** One challenge's section of a parsed workbook payload. */
export const workbookSection = (payload: any, challenge: string) => payload.workbook.challenges.find((c: any) => c.challenge === challenge);
