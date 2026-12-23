import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type ControlService, type ControlOptions } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import type { TempCleanup } from './temp-cleanup.js';
import { internalsOf } from './control-service-internals.js';
import { buildControlService } from './control-service-harness.js';

/**
 * Building blocks for contract fixtures that inject bindings directly (no dispatch call). Every call builds fresh objects
 * and nothing here is module-level state or asserts. Cleanup registration of the service (`stopAll`) and `bindRoot` stay
 * with the caller, because the fixtures differ in exactly those steps.
 */

/** Client whose every session is a child of `root`, with no transcript, no children and an accepting abort. */
export const stubClient = () => ({
  session: {
    get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root' } }),
    messages: async () => ({ data: [] }),
    children: async () => ({ data: [] }),
    abort: async () => ({ data: true })
  }
});

/** Creates `<root>/<relative>` and returns it. */
export function materialsIn(root: string, relative = 'workspace/X/materials'): string {
  const dir = join(root, relative);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Challenges without target or material records that all share one materials directory. */
export const sharedChallenges = (materialsDir: string, ids: readonly string[] = ['X', 'Y']) =>
  ids.map(id => ({ id, title: null, target: null, reachability: null, materials: [], materialsDir }));

/** `<root>/experience.sqlite`, closed by the caller's per-case cleanup. */
export function storeIn(temp: TempCleanup, root: string, redactions?: string[]): ExperienceStore {
  const store = new ExperienceStore(join(root, 'experience.sqlite'), redactions);
  temp.register(() => store.close());
  return store;
}

/** A ControlService on `stubClient`: run `A`, workdir `<root>/opencode`, skills `<root>/skills` unless overridden. */
export const createStubService = (root: string, options: Omit<ControlOptions, 'client' | 'workdir' | 'skillRoot'> & { workdir?: string; skillRoot?: string }) =>
  buildControlService({ client: stubClient() as never, runId: 'A', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), ...options });

/** Injects a dispatched binding under `root`; `challengeId` is omitted entirely when not given. */
export function bindSession(service: ControlService, sessionID: string, role: string, challengeId?: string,
  expiresAt = Date.now() + 60_000, boundAt = Date.now()): void {
  service.bindings.set(sessionID, {
    sessionID, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt, state: 'active', boundAt,
    ...(challengeId ? { challengeId } : {})
  });
}

/** `bindSession`, plus a delivered running execution `ex-<sessionID>` of run `A` when the session has a challenge. */
export function bindWorking(service: ControlService, sessionID: string, role: string, challengeId?: string, expiresAt?: number): void {
  bindSession(service, sessionID, role, challengeId, expiresAt);
  if (!challengeId) return;
  internalsOf(service).executions.set(`ex-${sessionID}`, {
    ref: `ex-${sessionID}`, childID: sessionID, role: role as never, state: 'running', run: 'A', parent: 'root', challengeId,
    delivered: true, source: { status: 'conflict' } as never
  } as never);
}

/** `tool.execute` with numbered call / message ids; `next` advances the same counter for a caller's other ids. */
export function createToolCaller(service: ControlService) {
  let n = 0;
  const next = () => ++n;
  const call = (session: string, tool: string, args: Record<string, unknown> = {}) => {
    const id = next();
    return service.handle(session, 'tool.execute', { tool, callID: `c${id}`, messageID: `m${id}`, args }) as Promise<any>;
  };
  return { call, next };
}

/** Root transcript built from the service's `dispatch.register` audit: call `dispatch-<sid>` names child `<sid>`. */
export const dispatchTranscript = (service: () => ControlService) => async ({ sessionID }: { sessionID: string }) => ({
  data: sessionID !== 'root' ? [] : [{
    info: { id: 'dispatches', sessionID: 'root', role: 'user' },
    parts: service().audit.filter(r => r.op === 'dispatch.register').map(r => {
      const callID = (r.detail as { callID: string }).callID;
      return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice('dispatch-'.length) } } };
    })
  }]
});
