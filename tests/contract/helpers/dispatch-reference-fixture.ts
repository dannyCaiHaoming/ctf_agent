import type { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import { buildDispatchReferences, type DispatchReferenceEntry, type DispatchReferenceRole, type DispatchReferencesBlock } from '../../../apps/launcher/src/workbook.js';
import { createControlHarness, parseContext } from './control-service-harness.js';
import type { TempCleanup } from './temp-cleanup.js';

/** B3c dispatch ControlService fixture and pure workbook rows shared by the dispatch_references test files. */
export const RUN = 'b3c-run';

function rawInsert(store: ExperienceStore, note: Record<string, unknown> | null, opts: {
  challenge?: string; run?: string; role?: string; kind?: string; session?: string; sequence?: number;
} = {}) {
  const run = opts.run ?? RUN, challenge = opts.challenge ?? 'X', role = opts.role ?? 'recon', kind = opts.kind ?? 'decision';
  const sequence = opts.sequence ?? Number((store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get(run, challenge) as any).n);
  const now = Date.now();
  const inserted = store.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,sequence,kind,note_json,status,original_complete,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,'completed',1,?,?)`).run(`raw-${run}-${challenge}-${sequence}-${Math.random()}`, run, challenge,
    opts.session ?? `raw-${role}`, role, sequence, kind, note === null ? null : JSON.stringify(note), now, now);
  return Number(inserted.lastInsertRowid);
}

export function createB3cFixture(temp: TempCleanup, opts: {
  store?: boolean; storeRedactions?: string[]; redactions?: string[]; context?: Record<string, unknown>;
  contextWorkbook?: boolean; budget?: Record<string, unknown>;
} = {}) {
  const h = createControlHarness(temp, {
    runId: RUN,
    budget: { maxModelCalls: 200, maxObservableTokens: 400_000, maxToolJobs: 20, allowParallelStaticAnalysis: true, ...(opts.budget ?? {}) } as never,
    challenges: [{ id: 'X' }, { id: 'Y' }],
    store: opts.store === false ? false : { redactions: opts.storeRedactions ?? [] },
    ...(opts.redactions !== undefined ? { redactions: opts.redactions } : {}),
    context: { workbook: opts.contextWorkbook ?? true, ...(opts.context ?? {}) } as never,
    expiresInMs: 3_600_000,
    maxConcurrentSolversPerChallenge: 20
  });
  const { service: c, store } = h;
  let seq = 0;
  const id = (prefix: string) => `${prefix}-${++seq}`;
  const exec = (sid: string, tool: string, args: object = {}, extra: { callID?: string; messageID?: string } = {}) =>
    h.execute(sid, tool, args, extra) as Promise<any>;
  const before = (sid: string, tool: string, args: object = {}, extra: { callID?: string } = {}) =>
    h.before(sid, tool, args, extra) as Promise<any>;
  const assign = (role: string, challenge = 'X', extra: Record<string, unknown> = {}) =>
    exec('root', 'challenge.assign', { role, challenge, ...extra });
  const unassign = (role: string, challengeSession = 'root') =>
    exec(challengeSession, 'challenge.unassign', { role });
  const prepare = async (sid: string, o: { placement?: string; messageID?: string; callID?: string; visibleVersion?: string } = {}) => {
    const placement = o.placement ?? 'chat.message', messageID = o.messageID ?? id('pm'), callID = o.callID ?? id('pc');
    const input = { placement, messageID, callID, ...(o.visibleVersion !== undefined ? { visibleVersion: o.visibleVersion } : {}) };
    const res = await h.prepare(sid, input) as any;
    return { res, payload: typeof res?.text === 'string' ? parseContext(res.text) : undefined, input };
  };
  const present = (sid: string, p: { res: any; input: { placement: string; messageID: string; callID: string } }, agent = 'domain-solver') =>
    c.handle(sid, 'model.call', {
      agent, provider: 'stub', model: 'scripted', messageID: p.input.messageID,
      contextDeliveries: [{ version: p.res.version, placement: p.input.placement, messageID: p.input.messageID, callID: p.input.callID }]
    }) as Promise<any>;
  const dispatch = async (child: string, o: {
    role?: string; challenge?: string; focus_ids?: number[]; background?: boolean; resume?: boolean; version?: string;
    prompt?: string; callID?: string; assignFirst?: boolean; after?: boolean;
  } = {}) => {
    const role = o.role ?? 'domain-solver', challenge = o.challenge ?? 'X', callID = o.callID ?? id('dispatch');
    h.setIdentity(child, role);
    h.recordTask(callID, child);
    const assignFirst = o.assignFirst ?? (role !== 'recovery-critic');
    if (assignFirst) await exec('root', 'challenge.assign', {
      role, challenge, ...(o.version !== undefined ? { version: o.version } : {}),
      ...(o.focus_ids !== undefined ? { focus_ids: o.focus_ids } : {})
    }, { callID: id('assign') });
    await h.before('root', 'task', {
      subagent_type: role, background: o.background ?? true, ...(o.resume ? { task_id: child } : {}),
      ...(o.prompt !== undefined ? { prompt: o.prompt } : {})
    }, { callID });
    if (o.after ?? true) await c.handle('root', 'tool.after', { tool: 'task', callID, metadata: { sessionId: child }, output: 'running' });
    await c.handle(child, 'chat.message', { agent: role, messageID: id('u') });
    return { callID, execution: h.execution(child) };
  };
  const finish = (child: string, state: 'completed' | 'error' = 'completed', messageID = id('done')) => {
    const e = h.execution(child);
    return c.handle('root', 'chat.message', { agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic: true,
      text: `<task id="${child}" state="${state}">\n<summary>Background task ${state === 'error' ? 'failed' : 'completed'}: [ctf:${e.ref}]</summary>\n<result>synthetic</result>` }] }) as Promise<any>;
  };
  const publishPackage = async (solver = id('pkg-solver')) => {
    await dispatch(solver, { role: 'domain-solver', challenge: 'X' });
    await exec(solver, 'workspace.write', { path: 'work/candidate.txt', content: 'candidate' });
    const { ref } = await exec(solver, 'artifact.publish', { source: 'file', path: 'work/candidate.txt' });
    const { version } = await exec(solver, 'package.publish', { candidate: { ref, start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
    await finish(solver);
    return version as string;
  };
  return {
    c, ...h, store, exec, before, assign, unassign, prepare, present, dispatch, finish, publishPackage, id,
    insert: (note: Record<string, unknown> | null, opts?: Parameters<typeof rawInsert>[2]) => {
      if (!store) throw new Error('fixture has no store');
      return rawInsert(store, note, opts);
    }
  };
}

export function pureRow(id: number, slot: string, extra: Record<string, unknown> = {}, opts: { role?: string; sequence?: number; kind?: string } = {}) {
  return {
    id, sequence: opts.sequence ?? id, kind: opts.kind ?? 'decision', role: opts.role ?? 'recon',
    note_json: { slot, text: `synthetic ${slot} entry ${id}`, ...extra }
  };
}

export function buildPure(rows: any[], focusIds: number[], role: DispatchReferenceRole = 'domain-solver', opts: {
  challenge?: string; refKinds?: ReadonlyMap<string, string>; clean?: (t: string) => string;
} = {}) {
  return buildDispatchReferences({
    role, challenge: opts.challenge ?? 'X', focusIds, rows,
    refKinds: opts.refKinds, clean: opts.clean ?? ((t: string) => t)
  });
}

export function entryById(block: DispatchReferencesBlock, id: number): DispatchReferenceEntry | undefined {
  return block.entries.find(e => e.id === id);
}
