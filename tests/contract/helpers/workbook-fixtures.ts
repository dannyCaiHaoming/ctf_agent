import { join } from 'node:path';
import type { ControlService } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import { bindSession, bindWorking, createStubService, materialsIn, sharedChallenges } from './bound-service.js';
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
  const root = cleanup.tempDir('workbook-'), materials = materialsIn(root);
  const store = openWorkbookStore(cleanup, join(root, 'experience.sqlite'));
  // Half a minute off a whole minute: remaining_min (part of the Coordinator view version) cannot change during a test.
  const service = createStubService(root, { experienceStore: store, expiresAt: Date.now() + 30 * 60000 + 30000,
    budget: { maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3 }, redactions: [WORKBOOK_RUN_SECRET],
    challenges: sharedChallenges(materials) });
  service.bindRoot('root');
  for (const [id, role] of Object.entries(ROLES)) bindWorking(service, id, role, 'X');
  bindSession(service, 'recon-y', 'recon', 'Y');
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
