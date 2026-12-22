import { expect } from 'vitest';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {type RunBudget} from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore, type PublicPublication, type ReconReadToolResult } from '../../../apps/launcher/src/experience-store.js';
import type {ArtifactSource} from '../../../apps/launcher/src/artifact-tools.js';
import type { TempCleanup } from './temp-cleanup.js';
import { bindSession, createStubService } from './bound-service.js';

/** Stub ControlService, seeded recon rows and typed readers shared by the recon.read bound test files. */
export const asRecord = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected object');
  return value as Record<string, unknown>;
};
export const firstRecord = (value: unknown): Record<string, unknown> => {
  if (!Array.isArray(value) || value.length === 0) throw new Error('expected non-empty record array');
  return asRecord(value[0]);
};
export const asString = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('expected string');
  return value;
};
export const asNumber = (value: unknown): number => {
  if (typeof value !== 'number') throw new Error('expected number');
  return value;
};
export const parseExport = (bytes: Buffer): Record<string, unknown> => {
  const text = bytes.toString('utf8');
  const start = text.indexOf('```json\n');
  const end = text.lastIndexOf('\n```');
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return asRecord(JSON.parse(text.slice(start + '```json\n'.length, end)));
};

export interface PublisherAccess {
  publish(dir: string, source: ArtifactSource, bytes: Buffer, originalComplete: boolean | null, args: Record<string, unknown>, active: () => void): Promise<PublicPublication>;
  bytes(run: string, challenge: string, ref: unknown): Promise<{bytes: Buffer; record: PublicPublication}>;
  read(run: string, challenge: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}
interface ServiceInternals {
  bindings: Map<string, Record<string, unknown>>;
  executions: Map<string, Record<string, unknown>>;
  processFailures: Map<string, {at: number; callID?: string}>;
  publications: PublisherAccess;
  disabledRoles: ReadonlySet<string>;
}

interface FixtureOptions {
  runId?: string;
  challenges?: string[];
  budget?: Partial<RunBudget>;
  redactions?: string[];
  storeRedactions?: string[];
  context?: {index?: 'full' | 'summary'; workbook?: boolean};
}
export function createReconReadFixture(cleanup: TempCleanup, options: FixtureOptions = {}) {
  const run = options.runId ?? 'A';
  const root = cleanup.tempDir('recon-read-bounds-');
  const challengeIds = options.challenges ?? ['X'];
  const challenges = challengeIds.map(id => {
    const materialsDir = join(root, 'workspace', id, 'materials');
    mkdirSync(materialsDir, {recursive: true});
    return {id, title: null, target: null, reachability: null, materials: [], materialsDir};
  });
  const store = new ExperienceStore(join(root, 'experience.sqlite'), options.storeRedactions ?? []);
  cleanup.register(() => { if (store.db.isOpen) store.close(); });
  const service = createStubService(root, {
    context: options.context ?? {index: 'full', workbook: true},
    runId: run, experienceStore: store,
    expiresAt: Date.now() + 3_600_000,
    ...(options.redactions ? {redactions: options.redactions} : {}),
    budget: {maxModelCalls: 500, maxObservableTokens: 100_000, maxToolJobs: 20, ...(options.budget ?? {})},
    challenges,
  });
  cleanup.register(() => service.stopAll('test end'));
  service.bindRoot('root');
  const internals = service as unknown as ServiceInternals;
  const bind = (sessionID: string, role: string, challengeId?: string) => bindSession(service, sessionID, role, challengeId, Date.now() + 600_000);
  const execution = (sessionID: string, role: string, challengeId = 'X') => {
    internals.executions.set(`ex-${sessionID}`, {ref: `ex-${sessionID}`, childID: sessionID, role, state: 'running', run, parent: 'root', challengeId, delivered: true, source: {status: 'conflict'}});
  };
  const bindRecon = (sessionID = 'recon', challengeId = 'X') => { bind(sessionID, 'recon', challengeId); execution(sessionID, 'recon', challengeId); };
  let seq = 0;
  const read = (args: Record<string, unknown> = {}, sessionID = 'recon') =>
    service.handle(sessionID, 'tool.execute', {tool: 'recon.read', callID: `rr-${++seq}`, messageID: `rm-${seq}`, args}) as Promise<ReconReadToolResult>;
  const artifactRead = async (ref: string, sessionID = 'recon') => {
    const chunks: Buffer[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 200; page++) {
      const result = asRecord(await service.handle(sessionID, 'tool.execute', {tool: 'artifact.read', callID: `ar-${++seq}`, messageID: `am-${seq}`, args: {ref, ...(cursor ? {cursor} : {})}}));
      chunks.push(Buffer.from(asString(result.data), 'base64'));
      if (typeof result.nextCursor !== 'string' || !result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return Buffer.concat(chunks);
  };
  const publisherBytes = async (ref: string, runId = run, challenge = 'X') => (await internals.publications.bytes(runId, challenge, ref)).bytes;
  return {root, run, store, service, internals, bind, execution, bindRecon, read, artifactRead, publisherBytes};
}

export const scopeOf = (call: string, options: {run?: string; challenge?: string; session?: string; role?: string; message?: string} = {}) => ({
  run: options.run ?? 'A', challenge: options.challenge ?? 'X', session: options.session ?? 'recon',
  ...(options.role ? {role: options.role} : {}),
  call, message: options.message ?? `msg-${call}`,
});
export const rowIdOf = (store: ExperienceStore, call: string, run = 'A', challenge = 'X') => {
  const row = store.db.prepare('SELECT id FROM recon_turns WHERE run_id=? AND challenge_id=? AND call_id=?').get(run, challenge, call) as {id: number} | undefined;
  if (!row) throw new Error(`row not found: ${call}`);
  return Number(row.id);
};
export const seedTool = (store: ExperienceStore, call: string, options: {run?: string; challenge?: string; session?: string; role?: string; message?: string; args?: unknown; result?: unknown; status?: string} = {}) => {
  const scope = scopeOf(call, options);
  store.start(scope, 'workspace.read', options.args ?? {path: `work/${call}`});
  store.finish(scope, options.status ?? 'completed', options.result ?? {data: `result-${call}`});
  return rowIdOf(store, call, scope.run, scope.challenge);
};
interface BulkRowSpec {
  id?: number;
  sequence: number;
  call: string;
  run?: string;
  challenge?: string;
  session?: string;
  role?: string;
  step_id?: string;
  message_id?: string | null;
  kind?: string;
  tool?: string | null;
  args_json?: string;
  result_json?: string | null;
  note_json?: string | null;
  status?: string;
  visible_intent?: string | null;
  visible_observation?: string | null;
  args_meta_json?: string;
  result_meta_json?: string | null;
  args_shape_json?: string | null;
  result_sha256?: string | null;
  original_complete?: number;
}
export function bulkInsert(store: ExperienceStore, specs: BulkRowSpec[]) {
  const stmt = store.db.prepare(`INSERT INTO recon_turns(id,step_id,run_id,challenge_id,session_id,role,message_id,call_id,sequence,kind,tool,args_json,args_meta_json,args_shape_json,status,result_json,result_meta_json,result_sha256,result_size,original_complete,visible_intent,visible_observation,note_json,created_at,updated_at,finished_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const now = Date.now();
  store.db.exec('BEGIN IMMEDIATE');
  try {
    for (const spec of specs) {
      const argsMeta = spec.args_meta_json ?? JSON.stringify({sha256: 'a'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'none'});
      const resultMeta = spec.result_meta_json === undefined
        ? (spec.result_json ? JSON.stringify({sha256: 'b'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'none'}) : null)
        : spec.result_meta_json;
      stmt.run(
        spec.id ?? null, spec.step_id ?? `step-${spec.call}`, spec.run ?? 'A', spec.challenge ?? 'X', spec.session ?? 'recon', spec.role ?? 'recon',
        spec.message_id ?? null, spec.call, spec.sequence, spec.kind ?? 'tool', spec.tool ?? 'workspace.read',
        spec.args_json ?? '{"path":"work/a"}', argsMeta, spec.args_shape_json ?? null, spec.status ?? 'running',
        spec.result_json ?? null, resultMeta, spec.result_sha256 ?? null, spec.result_json ? Buffer.byteLength(spec.result_json, 'utf8') : null,
        spec.original_complete ?? 1, spec.visible_intent ?? null, spec.visible_observation ?? null, spec.note_json ?? null,
        now, now, spec.status && spec.status !== 'running' ? now : null,
      );
    }
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
