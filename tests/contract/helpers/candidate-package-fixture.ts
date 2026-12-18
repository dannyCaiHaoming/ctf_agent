import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ControlService } from '../../../apps/launcher/src/control-service.js';
import type { CompletionJudge } from '../../../apps/launcher/src/completion-tools.js';
import type { TempCleanup } from './temp-cleanup.js';

/**
 * Per-case candidate-package fixtures shared by the V17 delivery and verification contract tests (§3.7, §4). Real
 * files, jobs and publications; only SDK identity is a deterministic stub. `temp` is the caller's per-case cleanup
 * registry: the temporary root and the service are registered there (service stop runs before the root is removed),
 * so nothing is module-level or shared between cases. Nothing here asserts, swallows a refusal or supplies a default
 * that could let a negative case pass; every check stays in the calling `it(...)`.
 */

const INPUT_BYTES = Buffer.from([0, 255, 13, 10]);
const inputSha256 = () => createHash('sha256').update(INPUT_BYTES).digest('hex');

/**
 * The D-series package fixture (formerly duplicated verbatim in d-candidate-package, d-verifier-handoff,
 * d-verification-result and d-trusted-completion): challenges X (one material) and Y, Domain Solver and Engineer
 * bound to X, one mixed CRLF/UTF-8/binary source publication and one Engineer script publication. `judge` is the
 * d-trusted-completion variant: when given it becomes challenge X's completion judge with unlimited attempts unless
 * the judge overrides `limits`; when omitted no completion judge is configured.
 */
export async function createCandidatePackageFixture(temp: TempCleanup, judge?: any) {
  const root = temp.tempDir('d-package-');
  const materialsDir = join(root, 'X/materials'); await mkdir(materialsDir, { recursive: true }); await writeFile(join(materialsDir, 'input.bin'), INPUT_BYTES);
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: sessionID === 'other' ? 'engineer' : sessionID } }), children: async () => ({ data: [] }), messages: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const s = new ControlService({
    ...(judge ? { completionJudges: { X: { limits: { attempts: { kind: 'unlimited' } }, ...judge } } as Record<string, CompletionJudge> } : {}),
    runId: 'D-package', client: client as never, budget: { maxModelCalls: 100, maxObservableTokens: 100000 }, expiresAt: Date.now() + 60000,
    workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [{ name: 'input.bin', sha256: inputSha256(), bytes: 4 }], materialsDir },
      { id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: join(root, 'Y/materials') }]
  });
  temp.register(() => s.stopAll('test end'));
  s.bindRoot('root'); let n = 0;
  const exec = (sid: string, tool: string, args: object = {}) => s.handle(sid, 'tool.execute', { tool, args, callID: 'p' + (++n) }) as Promise<any>;
  async function bind(sid: string, role: string, challenge = 'X', version?: string) {
    await exec('root', 'challenge.assign', { role, challenge, ...(version ? { version } : {}) }); const callID = 't' + (++n);
    await s.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: true } });
    await s.handle('root', 'tool.after', { tool: 'task', callID, metadata: { sessionId: sid }, output: 'running' });
    await s.handle(sid, 'chat.message', { agent: role });
  }
  await bind('domain-solver', 'domain-solver'); await bind('engineer', 'engineer');
  const publish = async (sid: string, path: string, bytes: Buffer) => { await exec(sid, 'workspace.write', { path, content: bytes.toString('base64'), encoding: 'base64' }); return exec(sid, 'artifact.publish', { source: 'file', path }); };
  const source = await publish('domain-solver', 'work/mixed.bin', Buffer.concat([Buffer.from('log\r\n旗{é}'), INPUT_BYTES]));
  const script = await publish('engineer', 'work/solve.cjs', Buffer.from("process.stdout.write('candidate')"));
  const args = { candidate: { ref: source.ref, start: 5, end: 14 }, files: [{ kind: 'artifact', ref: script.ref, path: 'solve.cjs', purpose: 'script' }, { kind: 'material', name: 'input.bin', path: 'data/input.bin', purpose: 'input' }, { kind: 'artifact', ref: source.ref, path: 'evidence/raw.bin', purpose: 'evidence' }], argv: [process.execPath, 'solve.cjs'], extraction: 'Select bytes [5,14); no normalization', premises: ['External state unknown'] };
  const packages = () => s.publicationSnapshot().filter(p => p.source.kind as string === 'package');
  return { root, s, exec, bind, publish, source, script, args, packages, read: async (version: string, component = 'candidate', path?: string) => exec('engineer', 'package.read', { version, component, ...(path ? { path } : {}) }) };
}
export type CandidatePackageFixture = Awaited<ReturnType<typeof createCandidatePackageFixture>>;

/**
 * Writes named evidence files below `$<envVar>/<name>` only when that variable is set (the D gate runs set
 * D_VERIFIER_EVIDENCE_DIR, D_RESULT_EVIDENCE_DIR or D_COMPLETION_EVIDENCE_DIR); otherwise does nothing.
 */
export async function writeGateEvidence(envVar: string, name: string, items: Record<string, Buffer | object>) {
  const root = process.env[envVar]; if (!root) return; const dir = join(root, name); await mkdir(dir, { recursive: true });
  for (const [file, value] of Object.entries(items)) await writeFile(join(dir, file), Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2));
}

/** Synthetic redaction secret of the V4 Domain Solver delivery fixture. */
export const DELIVERY_SECRET = 'SECRET-TOKEN-V4';

/**
 * The V4 delivery fixture (formerly in v4-delivery-and-verification): one challenge X with one material, redaction of
 * DELIVERY_SECRET, only the Domain Solver bound. `judge` and `requireVerification` are forwarded only when set, so
 * "not provided" and explicit `false` stay distinct.
 */
export async function createSolverDeliveryFixture(temp: TempCleanup, opts: { judge?: CompletionJudge; requireVerification?: boolean } = {}) {
  const root = temp.tempDir('v4-delivery-'); const materialsDir = join(root, 'X/materials'); await mkdir(materialsDir, { recursive: true }); await writeFile(join(materialsDir, 'input.bin'), INPUT_BYTES);
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: sessionID.replace(/-\d+$/, '') } }), children: async () => ({ data: [] }), messages: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const s = new ControlService({
    runId: 'V4', client: client as never, redactions: [DELIVERY_SECRET], ...(opts.judge ? { completionJudges: { X: opts.judge } } : {}),
    budget: { maxModelCalls: 100, maxObservableTokens: 100000, ...(opts.requireVerification !== undefined ? { requireVerification: opts.requireVerification } : {}) }, expiresAt: Date.now() + 60000,
    workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [{ name: 'input.bin', sha256: inputSha256(), bytes: 4 }], materialsDir }]
  });
  temp.register(() => s.stopAll('test end'));
  s.bindRoot('root'); let n = 0;
  const exec = (sid: string, tool: string, args: object = {}) => s.handle(sid, 'tool.execute', { tool, args, callID: 'p' + (++n) }) as Promise<any>;
  async function bind(sid: string, role: string, version?: string) {
    await exec('root', 'challenge.assign', { role, challenge: 'X', ...(version ? { version } : {}) }); const callID = 't' + (++n);
    await s.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: true } });
    await s.handle('root', 'tool.after', { tool: 'task', callID, metadata: { sessionId: sid }, output: 'running' });
    await s.handle(sid, 'chat.message', { agent: role });
  }
  await bind('domain-solver', 'domain-solver');
  const publish = async (path: string, data: Buffer | string) => { const b = Buffer.from(data); await exec('domain-solver', 'workspace.write', { path, content: b.toString('base64'), encoding: 'base64' }); return exec('domain-solver', 'artifact.publish', { source: 'file', path }); };
  const pkg = async (args: Record<string, unknown>) => exec('domain-solver', 'package.publish', args);
  const prepare = (sid: string, body: Record<string, unknown>) => s.handle(sid, 'context.prepare', body) as Promise<any>;
  const projection = (r: any) => JSON.parse(String(r.text).slice(String(r.text).indexOf('\n') + 1));
  return { root, s, exec, bind, publish, pkg, prepare, projection };
}
export type SolverDeliveryFixture = Awaited<ReturnType<typeof createSolverDeliveryFixture>>;
