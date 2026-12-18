import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentAllowedActions, agentPermission, readProductConfig } from './helpers/v2-plugin-test-harness.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { EVAL_PRIMARY_EXPECTED_BUDGET, RELIABILITY_BOUNDS } from './eval-profile-expectations.js';

// V11 contract tests: release-profile, role-document and OpenCode-config reads, plus one frozen clock driving the host control layer.
// No model, no container, no target contact. Every assertion is about numbers, permissions and host-computed admission.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MINUTE = 60_000;
/** V11-1 raised the domain-solver turn wall clock from 8 to 12 minutes; V12-2 sets 11 and adds the post-closure admission limits. */
const TURN_MS = 11 * MINUTE;
const PRIMARY = 'release-profile.eval-primary.example.json';
const BASELINE = 'release-profile.eval-baseline.example.json';
const load = (name: string) => loadReleaseProfile(join(REPO, 'config', name));
/** Byte ceilings of the role documents V11 edits (V16-2 lowered recovery-critic.md to 3,500 B). Lower them only; the documents are prompt resident. */
const ROLE_DOC_MAX_BYTES = { 'recovery-critic.md': 3_500 };
/** Execution tools a read-only reviewer must never gain. */
const EXECUTION_TOOLS = ['ctf_job_run', 'ctf_http_request', 'ctf_workspace_write', 'ctf_callback_create'];

const cleanups: Array<() => unknown> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks(); });

const agentDoc = (role: string) => readFileSync(join(REPO, 'product', 'opencode', 'agents', `${role}.md`), 'utf8');
/** Wording without Markdown code spans, so the checks below do not depend on markup. */
const plain = (text: string) => text.replaceAll('`', '');
const toolIds = (text: string) => [...new Set(plain(text).match(/ctf_[a-z_]+/g) ?? [])];
const allowedTools = (role: string) => new Set(agentAllowedActions(readProductConfig(join(REPO, 'product', 'opencode', 'opencode.json')), role));
const readmeRow = () => readFileSync(join(REPO, 'config', 'README.md'), 'utf8').split('\n').find(line => line.includes('`solverClosureAfterTurnMs`（')) ?? '';

describe('V11-1: eval-primary turns enter soft closure after 11 minutes (V12-2) instead of 8', () => {
  it('loads with the 11-minute turn wall clock, the V10 reliability limits and every other budget value unchanged', async () => {
    expect((await load(PRIMARY)).budget).toEqual({ ...EVAL_PRIMARY_EXPECTED_BUDGET, wallClockMs: 30 * MINUTE, solverClosureAfterTurnMs: TURN_MS, ...RELIABILITY_BOUNDS });
  });

  it('keeps two full turns and the closure reserve inside the 30-minute wall clock', async () => {
    const { wallClockMs, solverClosureAfterTurnMs: turn, solverClosureReserveMs: reserve, solverClosureNoCandidateReserveMs: noCandidate, modelRequestTimeoutMs: request } = (await load(PRIMARY)).budget;
    expect(2 * turn! + reserve!).toBeLessThanOrEqual(wallClockMs);
    expect(noCandidate!).toBeLessThanOrEqual(reserve!);
    expect(request!).toBeLessThan(turn!);
  });

  it('leaves eval-baseline alone: it carries neither the turn wall clock nor the V10 reliability limits', async () => {
    const { budget } = await load(BASELINE);
    expect(budget).not.toHaveProperty('solverClosureAfterTurnMs');
    for (const key of Object.keys(RELIABILITY_BOUNDS)) expect(budget).not.toHaveProperty(key);
  });

  it('documents the new turn wall clock in config/README.md', () => {
    expect(readmeRow()).toContain('`solverClosureAfterTurnMs`（11 分）');
    for (const old of ['`solverClosureAfterTurnMs`（8 分）', '`solverClosureAfterTurnMs`（12 分）']) expect(readmeRow()).not.toContain(old);
  });

  it('the host control layer admits exploration at the former 8-minute cut and refuses it at 11 minutes', async () => {
    const { budget } = await load(PRIMARY);
    const start = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => start);
    const root = mkdtempSync(join(tmpdir(), 'v11-turn-pacing-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const materialsDir = join(root, 'X', 'materials');
    mkdirSync(materialsDir, { recursive: true });
    const client = { session: { get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
    const service = new ControlService({ client: client as never, runId: 'A', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: start + budget.wallClockMs,
      budget: { maxModelCalls: budget.maxSteps, maxObservableTokens: budget.maxObservableTokens, maxToolJobs: budget.maxToolJobs, solverStagnationThreshold: budget.solverStagnationThreshold,
        solverClosureAfterTurnMs: budget.solverClosureAfterTurnMs, solverClosureReserveMs: budget.solverClosureReserveMs, solverClosureNoCandidateReserveMs: budget.solverClosureNoCandidateReserveMs },
      challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir }] });
    cleanups.push(() => service.stopAll('test'));
    service.bindRoot('root');
    service.bindings.set('solver', { sessionID: 'solver', role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: start + 30 * MINUTE, state: 'active', boundAt: start, challengeId: 'X' });
    (service as any).executions.set('ex-solver', { ref: 'ex-solver', childID: 'solver', role: 'domain-solver', state: 'running', run: 'A', parent: 'root', challengeId: 'X', delivered: true, source: { status: 'conflict' }, dispatchedAt: start });
    const explore = (elapsedMs: number) => {
      vi.mocked(Date.now).mockReturnValue(start + elapsedMs);
      return service.handle('solver', 'tool.before', { tool: 'ctf_job_run', callID: `c-${elapsedMs}`, args: {} }).then(() => 'admitted', (error: Error) => error.message);
    };
    expect(await explore(8 * MINUTE)).toBe('admitted');
    expect(await explore(TURN_MS - 1)).toBe('admitted');
    expect(await explore(TURN_MS)).toMatch('solver closure: exploration disabled');
    const closures = service.audit.filter(record => record.op === 'solver.closure');
    expect(closures).toHaveLength(1);
    expect(closures[0]!.detail).toMatchObject({ challengeId: 'X', execution: 'ex-solver', trigger: 'turn_wall_clock', turnElapsedMs: TURN_MS, closureAfterTurnMs: TURN_MS });
  });
});

// V16-1: the section names (交付／不做／判別實驗優先), the located lines (首回合／首輪讀完題面與關鍵入口後／先盤點同一資料…),
// their verbatim phrases and the exact Latin-identifier sets of recovery-critic.md and domain-solver.md are no longer locked here.
// Replacements, none of which depends on a sentence of the role documents:
// - read-only Critic / no experiments: effective permissions (below) and the host refusal of every execution tool (below);
// - tools named by the Critic: every `ctf_*` id anywhere in recovery-critic.md is checked against its effective permissions (below);
// - generic wording / no leak: repo-boundaries (product/** carries no flag pattern or local challenge name, with violating samples);
// - byte ceiling: recovery-critic.md stays within 3,500 B (below; V16-2 lowered it from 7,680 B).
// Two-turn batching, early live testing and runtime-consumer inventory are guidance: V16 P2 manual review and V16-4 observation.
describe('V11-2: the Recovery Critic stays a read-only reviewer', () => {
  const critic = () => agentDoc('recovery-critic');
  const config = () => readProductConfig(join(REPO, 'product', 'opencode', 'opencode.json'));

  it('its effective managed tools are exactly the three read/note tools; execution and dispatch stay denied', () => {
    expect([...allowedTools('recovery-critic')].filter(tool => tool.startsWith('ctf_')).sort()).toEqual(['ctf_artifact_read', 'ctf_progress_note', 'ctf_progress_read']);
    for (const tool of [...EXECUTION_TOOLS, 'bash', 'edit', 'write', 'subagent', 'task']) expect(agentPermission(config(), 'recovery-critic', tool), tool).not.toBe('allow');
  });

  it('every ctf_* tool its document names is one it may call', () => {
    const allowed = allowedTools('recovery-critic');
    for (const tool of toolIds(critic())) expect(allowed, tool).toContain(tool);
  });

  it('the host refuses every execution tool to a Critic session and still admits its reads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'v11-critic-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const materialsDir = join(root, 'X', 'materials');
    mkdirSync(materialsDir, { recursive: true });
    const client = { session: { get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
    const service = new ControlService({ client: client as never, runId: 'A', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * MINUTE,
      budget: { maxModelCalls: 10, maxObservableTokens: 10_000, maxToolJobs: 4 }, challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir }] });
    cleanups.push(() => service.stopAll('test'));
    service.bindRoot('root');
    service.bindings.set('critic', { sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 20 * MINUTE, state: 'active', boundAt: Date.now() });
    const before = (tool: string) => service.handle('critic', 'tool.before', { tool, callID: `c-${tool}`, args: {} });
    for (const tool of ['ctf_progress_read', 'ctf_artifact_read']) await expect(before(tool), tool).resolves.toMatchObject({ allowed: true });
    for (const tool of [...EXECUTION_TOOLS, 'ctf_http_batch', 'ctf_artifact_publish', 'bash', 'subagent']) await expect(before(tool), tool).rejects.toThrow('tool not permitted');
  });

  it('stays concise: the role document fits its 3,500-byte ceiling', () => {
    expect(Buffer.byteLength(critic(), 'utf8')).toBeGreaterThan(0);
    expect(Buffer.byteLength(critic(), 'utf8')).toBeLessThanOrEqual(ROLE_DOC_MAX_BYTES['recovery-critic.md']!);
  });
});

describe('V11-3: the Domain Solver may run the live tests its guidance asks for', () => {
  it('job.run and http.request are allowed to the Domain Solver', () => {
    const allowed = allowedTools('domain-solver');
    for (const tool of ['job.run', 'http.request']) expect(allowed).toContain(`ctf_${tool.replaceAll('.', '_')}`);
  });
});
