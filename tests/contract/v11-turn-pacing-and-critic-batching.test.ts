import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';

// V11 contract tests: release-profile, role-document and OpenCode-config reads, plus one frozen clock driving the host control layer.
// No model, no container, no target contact. Every assertion is about numbers, wording, permissions and host-computed admission.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MINUTE = 60_000;
/** V11-1 raised the domain-solver turn wall clock from 8 to 12 minutes; V12-2 sets 11 and adds the post-closure admission limits. */
const TURN_MS = 11 * MINUTE;
const V12_CLOSURE_GRACE = { solverClosureGraceCalls: 4, solverClosureGraceMs: 3 * MINUTE };
const PRIMARY = 'release-profile.eval-primary.example.json';
const BASELINE = 'release-profile.eval-baseline.example.json';
const load = (name: string) => loadReleaseProfile(join(REPO, 'config', name));
/** V10 reliability limits of eval-primary; V11 changes none of them. */
const V10_RELIABILITY = { modelRequestTimeoutMs: 6 * MINUTE, modelHeaderTimeoutMs: 90_000, modelStreamIdleTimeoutMs: 90_000, maxProviderRetries: 3, maxChildReliabilityStops: 6 };
/** Byte ceilings of the role documents V11 edits. Lower them only; the documents are prompt resident. */
const ROLE_DOC_MAX_BYTES = { 'recovery-critic.md': 7_680 };
/** Execution tools a read-only reviewer must never gain. */
const EXECUTION_TOOLS = ['ctf_job_run', 'ctf_http_request', 'ctf_workspace_write', 'ctf_callback_create'];

const cleanups: Array<() => unknown> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks(); });

const agentDoc = (role: string) => readFileSync(join(REPO, 'product', 'opencode', 'agents', `${role}.md`), 'utf8');
/** Body of one `## heading` section: the heading line and every section after it are removed. */
const section = (doc: string, heading: string) => {
  const hit = doc.split(/^## /m).slice(1).find(part => part.slice(0, part.indexOf('\n')).trim() === heading);
  return hit ? hit.slice(hit.indexOf('\n') + 1) : '';
};
const linesWith = (text: string, needle: string) => text.split('\n').filter(line => line.includes(needle));
/** Wording without Markdown code spans, so the checks below do not depend on markup. */
const plain = (text: string) => text.replaceAll('`', '');
const toolIds = (text: string) => [...new Set(plain(text).match(/ctf_[a-z_]+/g) ?? [])];
/** Latin identifiers in guidance text; everything else is expected to be written in the shared working language. */
const latinIdentifiers = (text: string) => [...new Set(plain(text).match(/[A-Za-z][A-Za-z0-9_.]*/g) ?? [])].sort();
const openCode = () => JSON.parse(readFileSync(join(REPO, 'product', 'opencode', 'opencode.json'), 'utf8')) as { agent: Record<string, { permission: Record<string, string> }> };
const allowedTools = (role: string) => new Set(Object.entries(openCode().agent[role]!.permission).filter(([, verdict]) => verdict === 'allow').map(([tool]) => tool));
const readmeRow = () => readFileSync(join(REPO, 'config', 'README.md'), 'utf8').split('\n').find(line => line.includes('`solverClosureAfterTurnMs`（')) ?? '';

describe('V11-1: eval-primary turns enter soft closure after 11 minutes (V12-2) instead of 8', () => {
  it('loads with the 11-minute turn wall clock, the V10 reliability limits and every other budget value unchanged', async () => {
    expect((await load(PRIMARY)).budget).toEqual({ wallClockMs: 30 * MINUTE, maxSteps: 300, maxToolJobs: 64, maxObservableTokens: 3_000_000, allowHttpBatch: true, allowHttpBodyPacing: false,
      allowCallbackRespond: true, allowCallbackHttpStatic: true, callbackMaxActivePerSession: 6, solverStagnationThreshold: 4, solverClosureAfterTurnMs: TURN_MS,
      solverClosureReserveMs: 5 * MINUTE, solverClosureNoCandidateReserveMs: 2 * MINUTE, ...V12_CLOSURE_GRACE, ...V10_RELIABILITY, requireVerification: false });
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
    for (const key of Object.keys(V10_RELIABILITY)) expect(budget).not.toHaveProperty(key);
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

describe('V11-2: the Recovery Critic reads in one batched turn and delivers in the next', () => {
  const critic = () => agentDoc('recovery-critic');
  const paceLine = () => linesWith(section(critic(), '交付'), '首回合')[0] ?? '';

  it('交付 states the two-turn discipline: concurrent reads first, one progress note second, no serial spot checks', () => {
    for (const phrase of ['首回合將 ctf_progress_read 與最多 2–3 筆關鍵 ctf_artifact_read 並發讀完', '次回合直接以 ctf_progress_note 交付結論', '原則 2 回合內完成複核', '不逐筆串行抽查']) {
      expect(plain(paceLine())).toContain(phrase);
    }
    expect(linesWith(critic(), '逐筆串行')).toHaveLength(1);
  });

  it('names only tools the Critic may call and leaves its read-only boundary in place', () => {
    const allowed = allowedTools('recovery-critic');
    expect(toolIds(paceLine()).length).toBeGreaterThan(0);
    for (const tool of toolIds(paceLine())) expect(allowed).toContain(tool);
    for (const tool of EXECUTION_TOOLS) expect(allowed).not.toContain(tool);
    expect(section(critic(), '不做')).toContain('不做實驗');
  });

  it('stays concise: the role document fits its byte ceiling', () => {
    expect(Buffer.byteLength(critic(), 'utf8')).toBeLessThanOrEqual(ROLE_DOC_MAX_BYTES['recovery-critic.md']!);
  });
});

describe('V11-3: the Domain Solver reaches a live test early and inventories config consumers', () => {
  const experiments = () => section(agentDoc('domain-solver'), '判別實驗優先');
  const earlyLine = () => linesWith(experiments(), '首輪讀完題面與關鍵入口後')[0] ?? '';
  const consumersLine = () => linesWith(experiments(), '請求期重讀的消費點')[0] ?? '';

  it('判別實驗優先 asks for the first minimal live or isolated test right after the first reading pass', () => {
    for (const phrase of ['盡早執行第一個最小目標端或隔離容器實測（job.run／http.request）', '不把整輪牆鐘全耗在純靜態閱讀或反組譯']) expect(plain(earlyLine())).toContain(phrase);
  });

  it('asks for every request-time reader of a writable config to be checked before a restart is weighed, and for deterministic read-only sources before more guessed file names', () => {
    for (const phrase of ['已取得設定檔寫入原語但某鉤子僅啟動期生效時', '先逐一核對該設定檔所有請求期重讀的消費點', '再評估重啟', '已取得精確路徑只讀但無法列目錄時', '先排查確定性只讀來源', '暫存檔／fd 並發或除錯入口', '不重複猜固定檔名']) {
      expect(plain(consumersLine())).toContain(phrase);
    }
  });

  it('keeps both additions strictly generic: the only Latin identifiers are the named tools and the file-descriptor abbreviation', () => {
    expect(latinIdentifiers(earlyLine())).toEqual(['http.request', 'job.run']);
    expect(latinIdentifiers(consumersLine())).toEqual(['fd']);
    expect(latinIdentifiers(paceLineForV11_3())).toEqual(['ctf_artifact_read', 'ctf_progress_note', 'ctf_progress_read']);
  });

  it('names only tools the Domain Solver may call', () => {
    const allowed = allowedTools('domain-solver');
    for (const tool of ['job.run', 'http.request']) expect(allowed).toContain(`ctf_${tool.replaceAll('.', '_')}`);
  });
});

function paceLineForV11_3() {
  return linesWith(section(agentDoc('recovery-critic'), '交付'), '首回合')[0] ?? '';
}
