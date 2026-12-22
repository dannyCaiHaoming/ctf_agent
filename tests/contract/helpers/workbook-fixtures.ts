import { vi } from 'vitest';
import { join } from 'node:path';
import type { ControlService } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import { bindSession, bindWorking, createStubService, materialsIn, sharedChallenges } from './bound-service.js';
import type { TempCleanup } from './temp-cleanup.js';
import { parseContext, prepareContext } from './control-service-harness.js';
import { createPluginHarness } from './v2-plugin-test-harness.js';

/**
 * Workbook ControlService fixture shared by the workbook*.test.ts files (V17-P4).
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

// Unverified-premise design §2: every refuted entry names its premises. ASSUMED needs an open question on the challenge.
export const ASSUMED = [{statement: 'synthetic assumption behind the refutation', status: 'assumed', refs: []}];
export const OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};
export const SCOPE = 'synthetic tested scope';
/** Applies an entry-level workbook delta to a single-challenge view; slot lists stay ordered by id where they are upserted. */
export const merge = (view: any, d: any) => {
  const next = structuredClone(view);
  for (const id of d.removed) for (const slot of Object.keys(next.slots)) next.slots[slot] = next.slots[slot].filter((e: any) => e.id !== id);
  for (const e of d.upserted) {
    for (const slot of Object.keys(next.slots)) next.slots[slot] = next.slots[slot].filter((x: any) => x.id !== e.id);
    next.slots[e.slot] = [...next.slots[e.slot], e].sort((a: any, b: any) => a.id - b.id);
  }
  for (const k of Object.keys(d)) if (!['mode', 'upserted', 'removed'].includes(k)) next[k] = d[k];
  return next;
};
/** Routes the product plugin's control calls into `service`; `plugin` builds it with the two workbook tools. */
export function bridgePlugin(service: ControlService) {
  const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const b = JSON.parse(String(init?.body));
    try { return new Response(JSON.stringify({result: await service.handle(b.sessionID, b.operation, b.input)}), {status: 200}); }
    catch (error) { return new Response(JSON.stringify({error: String((error as Error).message)}), {status: 403}); }
  });
  const plugin = () => createPluginHarness({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: ['recon.note', 'recon.read']});
  return {mocked, plugin};
}
/** Inserts a raw slotted decision without write-time cleaning, to test presentation-time cleaning and per-entry failure. */
export function rawEntry(store: ExperienceStore, challenge: string, note: unknown, role = 'recon', updatedAt = Date.now()) {
  const sequence = Number((store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', challenge) as any).n);
  store.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,sequence,kind,note_json,status,original_complete,created_at,updated_at) VALUES(?,?,?,?,?,?,'decision',?,'completed',1,?,?)`)
    .run(`raw-${challenge}-${sequence}`, 'A', challenge, `raw-${role}`, role, sequence, JSON.stringify(note), updatedAt, updatedAt);
  return Number((store.db.prepare('SELECT MAX(id) AS id FROM recon_turns').get() as any).id);
}
export const coordinatorNote = (service: ControlService, args: Record<string, unknown>, call = `c${Math.random()}`) =>
  service.handle('root', 'tool.execute', {tool: 'recon.note', callID: call, messageID: `m-${call}`, args}) as Promise<any>;
