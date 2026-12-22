import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Product OpenCode config (roles, permissions, no per-role model) and the runtime `agent.<role>.model` override (MVP-2 #2), plus the
// static role-permission cases of V9, V10, V11 and V14.1 (V17-P1). The engine start is faked; no model, no container, no network.
const fake = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fake.start }));

import { loadOpenCodeConfig } from '../../packages/opencode-bridge/src/server.js';
import { assertV2ConfigStrict } from '../../packages/opencode-bridge/src/v2-config.js';
import { ControlService, normalizeNativeToolArgs } from '../../apps/launcher/src/control-service.js';
import { learnEpisodes } from '../../apps/launcher/src/episode-learning.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { launch, mergeAgentOptions } from '../../apps/launcher/src/launch.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import {
  agentAllowedActions, agentDisabled, agentManagedTools, agentPermission, createPluginHarness, hostPluginOptions, readProductConfig, ruleEffect
} from './helpers/v2-plugin-test-harness.js';

describe('OpenCode solve configuration admission', () => {
  it('rejects plaintext credentials and uninstalled provider adapters before server startup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'opencode-config-'));
    const path = join(root, 'opencode.json');
    try {
      await writeFile(path, JSON.stringify({ model: 'local/model', provider: { local: {
        npm: '@ai-sdk/openai-compatible', options: { apiKey: 'must-never-be-loaded-as-plaintext' }
      } } }));
      await expect(loadOpenCodeConfig(path)).rejects.toThrow(/env reference/);
      await writeFile(path, JSON.stringify({ model: 'local/model', provider: { local: { npm: 'uninstalled-adapter' } } }));
      await expect(loadOpenCodeConfig(path)).rejects.toThrow(/preinstalled/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

it('enables exactly 1 primary + 3 subagent product roles with fixed permissions and disables the 5 redundant roles and the opt-in static-analyst', async () => {
  const product = new URL('../../product/opencode/', import.meta.url);
  const config = readProductConfig();
  const mode = async (role: string) => /^---\r?\n[\s\S]*?^mode:\s*(\S+)\s*$[\s\S]*?^---/m.exec(await readFile(new URL(`agents/${role}.md`, product), 'utf8'))?.[1];
  const workspace = ['ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_diff', 'ctf_workspace_write'];
  const jobs = ['ctf_job_run', 'ctf_job_read', 'ctf_job_cancel'];
  const artifacts = ['ctf_artifact_publish', 'ctf_artifact_read'];
  const experience = ['ctf_experience_search', 'ctf_experience_read'];
  const active: Record<string, string[]> = {
    coordinator: ['ctf_challenge_assign', 'ctf_challenge_unassign', 'ctf_task_stop', 'ctf_verification_read', 'ctf_completion_request', 'ctf_progress_read', 'ctf_progress_note', 'ctf_recon_note'],
    // V4 §2.1: the Domain Solver packages its own exact candidate; engineer is disabled.
    'domain-solver': [...workspace, ...jobs, ...artifacts, 'ctf_package_publish', 'ctf_package_read', 'ctf_http_request', 'ctf_http_batch', 'ctf_callback_create', 'ctf_callback_poll', 'ctf_callback_close', ...experience, 'ctf_recon_read', 'ctf_recon_note'],
    verifier: [...workspace, ...jobs, 'ctf_artifact_read', 'ctf_package_read', 'ctf_package_prepare', 'ctf_verification_report'],
    // V8 §2.4: the run-scoped Recovery Critic additionally reads sanitized, published artifacts of this run.
    'recovery-critic': ['ctf_progress_read', 'ctf_progress_note', 'ctf_artifact_read']
  };
  const disabled = ['intake', 'recon', 'reference', 'strategy', 'engineer', 'static-analyst'];
  const builtins = ['build', 'plan', 'general', 'explore', 'title', 'summary', 'compaction'];
  const roles = Object.keys(config.agents);
  expect(roles.filter(role => !agentDisabled(config, role)).sort()).toEqual(Object.keys(active).sort());
  expect(roles.filter(role => agentDisabled(config, role)).sort()).toEqual([...builtins, ...disabled].sort());
  for (const role of builtins) expect(config.agents[role]).toEqual({ disabled: true });
  for (const role of disabled) {
    expect(config.agents[role]?.disabled).toBe(true);
    expect(await mode(role)).toBe('subagent');
  }
  expect(await mode('coordinator')).toBe('primary');
  for (const [role, tools] of Object.entries(active)) {
    expect(config.agents[role]!.disabled).not.toBe(true);
    if (role !== 'coordinator') expect(await mode(role)).toBe('subagent');
    const rules = config.agents[role]!.permissions!;
    expect(rules[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
    expect(agentPermission(config, role, 'doom_loop')).toBe('allow');
    expect(agentPermission(config, role, 'some_unlisted_tool')).toBe('deny');
    expect(agentManagedTools(config, role)).toEqual([...tools].sort());
    // v2 dispatch is the native `subagent` tool; only the Coordinator may dispatch (v1 `task` is denied everywhere).
    expect(agentPermission(config, role, 'subagent')).toBe(role === 'coordinator' ? 'allow' : 'deny');
    expect(agentPermission(config, role, 'task')).toBe('deny');
  }
  // V14: the opt-in static-analyst reads only. Exact rule list, so any added grant fails here.
  const analyst = ['ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_diff', 'ctf_artifact_read', ...experience];
  expect(config.agents['static-analyst']).toEqual({ disabled: true, permissions: [{ action: '*', resource: '*', effect: 'deny' },
    ...['doom_loop', 'read', 'skill', ...analyst].map(action => ({ action, resource: '*', effect: 'allow' }))] });
  expect(agentPermission(config, 'engineer', 'ctf_http_request')).toBe('deny');
  expect(agentPermission(config, 'verifier', 'ctf_http_request')).toBe('deny');
  for (const tool of ['ctf_completion_request', 'ctf_verification_report', 'ctf_package_prepare']) expect(agentPermission(config, 'domain-solver', tool)).toBe('deny');
  for (const key of ['provider', 'providers', 'model', 'small_model', 'plugin', 'plugins', 'default_agent', 'skills', 'policies', 'agent', 'permission']) expect(config).not.toHaveProperty(key);
  expect(config.permissions[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
  expect(ruleEffect(config.permissions, 'doom_loop')).toBe('allow');
  expect(ruleEffect(config.permissions, 'subagent')).toBe('deny');
  const assertNoAsk = (value: unknown): void => {
    expect(value).not.toBe('ask');
    if (value && typeof value === 'object') Object.values(value).forEach(assertNoAsk);
  };
  assertNoAsk(config.permissions);
  assertNoAsk(config.agents);
  // The product file is a native v2.5.1 Config (strict keys), the launcher only adds runtime sections.
  expect(() => assertV2ConfigStrict(config)).not.toThrow();
});

it('product assets set no per-role model; role model overrides come only from the runtime config', async () => {
  const { readdir } = await import('node:fs/promises');
  const product = new URL('../../product/opencode/', import.meta.url);
  const config = readProductConfig();
  for (const [role, entry] of Object.entries(config.agents)) {
    expect(entry, role).not.toHaveProperty('model');
  }
  const files = (await readdir(new URL('agents/', product))).filter(name => name.endsWith('.md'));
  expect(files.length).toBeGreaterThan(0);
  for (const name of files) {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(await readFile(new URL(`agents/${name}`, product), 'utf8'))?.[1] ?? '';
    expect(frontmatter, name).not.toMatch(/^model\s*:/m);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Static role permissions carried over from V9-2, V10-2, V11-2/3 and V14.1. Queries that the exact role sets above already decide
// were removed (see the V17-P1 report); what stays is either not implied by those sets (wildcard-safe denials, tools outside
// `ctf_*`, the Coordinator's job tools) or is a host behaviour (background-only dispatch, the host refusal of a Critic).
// V16-1 notes kept from the old files: the Coordinator's zero-note re-dispatch wording, the Solver's `## 交回` / closure batching
// wording and the Coordinator's `parallel_static_analysis` / `async_jobs` lines are no longer locked; whether the model re-dispatches,
// batches or orders its first round is guidance (V16 P2 manual review and V16-4 observation).

describe('role permissions: dispatch, hand-back, live tests and running handles', () => {
  it('only the Coordinator may dispatch, recovery-critic is an enabled role, and native subagent dispatch always runs in the background', () => {
    const config = readProductConfig();
    expect(agentPermission(config, 'coordinator', 'subagent')).toBe('allow');
    for (const role of ['recovery-critic', 'domain-solver', 'static-analyst']) expect(agentPermission(config, role, 'subagent'), role).not.toBe('allow');
    expect(agentDisabled(config, 'recovery-critic')).toBe(false);
    expect(normalizeNativeToolArgs('subagent', { agent: 'static-analyst', background: true })).toMatchObject({ subagent_type: 'static-analyst', background: true });
    expect(() => normalizeNativeToolArgs('subagent', { agent: 'static-analyst', background: false })).toThrow(/subagent always runs in the background/);
  });

  it('the Domain Solver may call its closure hand-back, live-test and running-handle tools; the job tools are not the Coordinator\'s', () => {
    const config = readProductConfig(), solver = new Set(agentAllowedActions(config, 'domain-solver'));
    // V10-2: publish and workbook write in closure. V11-3: the live tests its guidance asks for (explicitly allowed, not by wildcard).
    for (const tool of ['ctf_artifact_publish', 'ctf_recon_note']) expect(agentPermission(config, 'domain-solver', tool), tool).toBe('allow');
    for (const tool of ['job.run', 'http.request']) expect(solver).toContain(`ctf_${tool.replaceAll('.', '_')}`);
    // V14.1: the running-handle tools.
    for (const tool of ['ctf_job_run', 'ctf_job_read', 'ctf_job_cancel']) {
      expect(agentPermission(config, 'domain-solver', tool), tool).toBe('allow');
      expect(agentPermission(config, 'coordinator', tool), tool).not.toBe('allow');
    }
  });
});

// V11-2: the Recovery Critic stays a read-only reviewer. Its exact managed tools and its `subagent`/`task` denial are asserted by the
// product-role test above; replacements for the former role-document locks: effective permissions, the host refusal of every
// execution tool, and every `ctf_*` id named by recovery-critic.md checked against its permissions. Generic wording without leaks is
// checked by repo-boundaries; its byte ceiling by tool-contracts-and-budgets.
describe('V11-2: the Recovery Critic stays a read-only reviewer', () => {
  /** Execution tools a read-only reviewer must never gain. */
  const EXECUTION_TOOLS = ['ctf_job_run', 'ctf_http_request', 'ctf_workspace_write', 'ctf_callback_create'];
  const MINUTE = 60_000;
  const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); } });

  it('execution tools and the built-in editors stay denied to it', () => {
    for (const tool of [...EXECUTION_TOOLS, 'bash', 'edit', 'write']) expect(agentPermission(readProductConfig(), 'recovery-critic', tool), tool).not.toBe('allow');
  });

  it('every ctf_* tool its document names is one it may call', () => {
    const doc = readFileSync(new URL('../../product/opencode/agents/recovery-critic.md', import.meta.url), 'utf8').replaceAll('`', '');
    const allowed = new Set(agentAllowedActions(readProductConfig(), 'recovery-critic'));
    for (const tool of [...new Set(doc.match(/ctf_[a-z_]+/g) ?? [])]) expect(allowed, tool).toContain(tool);
  });

  it('the host refuses every execution tool to a Critic session and still admits its reads', async () => {
    const root = temp.tempDir('v11-critic-');
    const materialsDir = join(root, 'X', 'materials');
    mkdirSync(materialsDir, { recursive: true });
    const client = { session: { get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
    const service = new ControlService({ client: client as never, runId: 'A', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * MINUTE,
      budget: { maxModelCalls: 10, maxObservableTokens: 10_000, maxToolJobs: 4 }, challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir }] });
    temp.register(() => service.stopAll('test'));
    service.bindRoot('root');
    service.bindings.set('critic', { sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 20 * MINUTE, state: 'active', boundAt: Date.now() });
    const before = (tool: string) => service.handle('critic', 'tool.before', { tool, callID: `c-${tool}`, args: {} });
    for (const tool of ['ctf_progress_read', 'ctf_artifact_read']) await expect(before(tool), tool).resolves.toMatchObject({ allowed: true });
    for (const tool of [...EXECUTION_TOOLS, 'ctf_http_batch', 'ctf_artifact_publish', 'bash', 'subagent']) await expect(before(tool), tool).rejects.toThrow('tool not permitted');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// MVP-2 #2: optional runtime `agent.<role>.model`, load-time adapter/list checks, and three separate model evidence layers.
describe('MVP-2 #2 runtime agent model overrides', () => {
  type Sent = { plugins: Array<{ package: string; options: Record<string, unknown> }>; agents?: Record<string, Record<string, any>>; policies?: Array<{ action: string; resource: string; effect: string }> } & Record<string, unknown>;
  /** provider.use rules of the strict v2 server config, in last-match-wins order. */
  const providerRules = (config: Sent) => (config.policies ?? []).filter(p => p.action === 'provider.use');
  const SECRET = 'fictional-mvp2-model-key-0123456789';
  const SLASH_MODEL = 'volcengine/deepseek-v4.1-flash';
  let dir: string;
  let sent: Sent;
  let agentsData: unknown[];
  let rawAdmission: unknown;
  let rawExplicit: unknown;
  const msg = (sessionID: string) => ({ info: { id: `msg-${sessionID}`, sessionID, role: 'assistant', agent: 'coordinator',
    tokens: { input: 400, output: 150, reasoning: 50 }, parentID: `user-${sessionID}`, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'done' }] });
  const user = (id: string) => ({ info: { id: `user-${id}`, role: 'user', time: { created: 1 } },
    parts: id === 'root' ? [{ type: 'tool', tool: 'task', callID: 'dispatch', state: { metadata: { sessionId: 'child' } } }] : [] });
  const makeClient = () => ({ track: () => undefined, app: { agents: async () => ({ data: agentsData }), skills: async () => ({ data: [] }) }, session: {
    create: async () => ({ data: { id: 'root' } }),
    promptAsync: async () => ({}),
    get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: sessionID === 'root' ? undefined : 'root', agent: 'domain-solver', title: sessionID } }),
    children: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root' ? [{ id: 'child' }] : [] }),
    messages: async ({ sessionID }: { sessionID: string }) => ({ data: [user(sessionID), msg(sessionID)] }),
    status: async () => ({ data: { root: { type: 'idle' }, child: { type: 'busy' } } }),
    abort: async () => ({ data: true })
  } });
  const baseConfig = () => ({ model: 'fake/model', provider: { fake: {
    npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:MVP2_MODEL_TEST_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {}, alt: {} }
  } } } as Record<string, any>);
  const writeConfig = async (value: unknown) => writeFile(join(dir, 'opencode.json'), typeof value === 'string' ? value : JSON.stringify(value));
  const withAgent = async (agent: unknown, patch: (c: Record<string, any>) => void = () => {}) => {
    const value = baseConfig(); patch(value); value.agent = agent; await writeConfig(value);
  };
  const json = async (name: string) => JSON.parse(await readFile(join(dir, 'runs/run', name), 'utf8'));
  const productAgents = async () => JSON.parse(await readFile(join(process.cwd(), 'product/opencode/opencode.json'), 'utf8')).agents;

  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(join(tmpdir(), 'mvp2-agent-models-')));
    agentsData = []; rawAdmission = undefined; rawExplicit = undefined;
    process.env.MVP2_MODEL_TEST_KEY = SECRET;
    await writeConfig(baseConfig());
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'offline', statement: 'fixture' }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 'test', opencode: { configPath: 'opencode.json' }, challenges: 'challenges.json', reference: { enabled: false },
      budget: { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 1, maxObservableTokens: 10000 }, os: { platform: 'macos' } }));
    fake.start.mockReset();
    fake.start.mockImplementation(async (options: { config: Sent }) => { sent = options.config; return { client: makeClient(), close: async () => {}, version: 'fake-sdk-1' }; });
  });
  afterEach(async () => { delete process.env.MVP2_MODEL_TEST_KEY; await rm(dir, { recursive: true, force: true }); });

  async function run() {
    return launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', onStarted: async ({ rootId }) => {
      const opts = hostPluginOptions(sent);
      const h = createPluginHarness({ ...opts, tools: [] });
      const post = (operation: string, input: unknown) => fetch(opts.controlUrl, { method: 'POST', headers: { authorization: `Bearer ${opts.controlToken}` },
        body: JSON.stringify({ sessionID: rootId, operation, input }) });
      await h.context({ sessionID: rootId, agent: 'coordinator', model: { providerID: 'fake', id: 'model' }, maxTokens: 1000 });
      // A model.call that carries no provider/model: V15 host admission refuses it (effective allowed models) and the audit
      // records what was sent, never a configured or default model.
      rawAdmission = await (await post('model.call', { agent: 'coordinator', provider: '', requestMessageIDs: [], contextDeliveries: [] })).json();
      rawExplicit = await (await post('model.call', { agent: 'coordinator', provider: 'fake', model: 'model', requestMessageIDs: [], contextDeliveries: [] })).json();
      await post('tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'offline' } });
      await h.toolBefore({ sessionID: rootId, tool: 'task', callID: 'dispatch', input: { subagent_type: 'domain-solver' } });
      await h.prompt({ sessionID: 'child', agent: 'domain-solver', messageID: 'user-child' });
      await h.toolAfter({ sessionID: rootId, tool: 'task', callID: 'dispatch', output: 'native terminal', metadata: { parentSessionId: rootId, sessionId: 'child' } });
    } });
  }
  const expectBlocked = async () => {
    await expect(run()).rejects.toThrow(/blocked_configuration/);
    expect(fake.start).not.toHaveBeenCalled();
  };

  describe('runtime agent model override: accepted declarations', () => {
    it('model-only override reaches OpenCode, keeps product options, and records configured intent in three places', async () => {
      await withAgent({ 'recovery-critic': { model: 'fake/alt' } });
      expect(await run()).toMatchObject({ code: 0, status: 'completed' });
      const base = await productAgents();
      expect(sent.agents!['recovery-critic']).toEqual({ ...base['recovery-critic'], model: 'fake/alt' });
      expect(sent.agents!['recovery-critic']).not.toHaveProperty('request');
      expect(sent.agents!['recovery-critic']).not.toHaveProperty('options');
      expect(sent.agents!.coordinator).toEqual(base.coordinator);
      expect(sent.model).toBe('fake/model');
      const state = await json('state/run.json');
      expect(state.configuredAgentModels).toEqual({ 'recovery-critic': 'fake/alt' });
      expect(state.agentOptions).toEqual({});
      expect(state.model).toBe('fake/model');
      expect(await json('evidence/inventory.json')).toEqual({ agents: [], skills: [], configuredAgentModels: { 'recovery-critic': 'fake/alt' } });
      const inventory = state.timeline.find((e: { event: string }) => e.event === 'inventory');
      expect(inventory.detail.configuredAgentModels).toEqual({ 'recovery-critic': 'fake/alt' });
      expect(await readFile(join(dir, 'runs/run/progress.md'), 'utf8')).toContain('fake/model');
    });
    it('model + options override accepts a model id that itself contains "/" (split on the first slash only)', async () => {
      await withAgent({ 'domain-solver': { model: `volcano-plan/${SLASH_MODEL}`, options: { reasoningEffort: 'low' } } }, c => {
        c.provider['volcano-plan'] = { npm: '@ai-sdk/openai-compatible', models: { [SLASH_MODEL]: {} } };
      });
      expect(await run()).toMatchObject({ code: 0 });
      const base = await productAgents();
      expect(sent.agents!['domain-solver']).toEqual({ ...base['domain-solver'], request: { ...base['domain-solver']?.request, body: { ...base['domain-solver']?.request?.body, reasoningEffort: 'low' } }, model: `volcano-plan/${SLASH_MODEL}` });
      const state = await json('state/run.json');
      expect(state.configuredAgentModels).toEqual({ 'domain-solver': `volcano-plan/${SLASH_MODEL}` });
      expect(state.agentOptions).toEqual({ 'domain-solver': { reasoningEffort: 'low' } });
    });
    it('different roles may use two different declared providers', async () => {
      await withAgent({ verifier: { model: 'second/m2' }, 'recovery-critic': { model: 'fake/alt' } }, c => {
        c.provider.second = { npm: '@ai-sdk/anthropic', models: { m2: {} } };
      });
      expect(await run()).toMatchObject({ code: 0 });
      expect(sent.agents!.verifier!.model).toBe('second/m2');
      expect(sent.agents!['recovery-critic']!.model).toBe('fake/alt');
      expect(sent.providers).toMatchObject({ fake: { package: '@ai-sdk/openai-compatible' }, second: { package: '@ai-sdk/anthropic' } });
      expect((await json('state/run.json')).configuredAgentModels).toEqual({ verifier: 'second/m2', 'recovery-critic': 'fake/alt' });
    });
    it('without runtime agent: product agents unchanged, configuredAgentModels and agentOptions are empty', async () => {
      expect(await run()).toMatchObject({ code: 0 });
      expect(sent.agents).toEqual(await productAgents());
      const state = await json('state/run.json');
      expect(state.configuredAgentModels).toEqual({});
      expect(state.agentOptions).toEqual({});
      expect((await json('evidence/inventory.json')).configuredAgentModels).toEqual({});
    });
    it('omitted enabled_providers admits any declared provider; a listed one becomes native provider.use policies', async () => {
      await withAgent({ verifier: { model: 'fake/alt' } });
      expect(await run()).toMatchObject({ code: 0 });
      expect(providerRules(sent)).toEqual([]);
      await rm(join(dir, 'runs'), { recursive: true, force: true });
      await withAgent({ verifier: { model: 'fake/alt' } }, c => { c.enabled_providers = ['fake']; });
      expect(await run()).toMatchObject({ code: 0 });
      expect(providerRules(sent)).toEqual([{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'fake', effect: 'allow' }]);
      expect(sent).not.toHaveProperty('enabled_providers');
      expect(sent).not.toHaveProperty('disabled_providers');
    });
    it('a legal disabled_providers becomes a trailing provider.use deny in the solve config', async () => {
      await withAgent({ verifier: { model: 'fake/alt' } }, c => { c.disabled_providers = ['unused']; });
      expect(await run()).toMatchObject({ code: 0 });
      expect(providerRules(sent)).toEqual([{ action: 'provider.use', resource: 'unused', effect: 'deny' }]);
      expect(sent).not.toHaveProperty('disabled_providers');
    });
    it('a model-level provider.npm inside the preinstalled adapters is accepted', async () => {
      await withAgent({ verifier: { model: 'fake/alt' } }, c => { c.provider.fake.models.alt = { provider: { npm: '@ai-sdk/openai' } }; });
      expect(await run()).toMatchObject({ code: 0 });
    });
  });

  describe('runtime agent model override: blocked before OpenCode starts', () => {
    const forbidden = ['prompt', 'permission', 'disable', 'mode', 'steps', 'tools', 'temperature', 'variant'];
    it.each<[string, unknown]>([
      ...forbidden.map((key): [string, unknown] => [`forbidden key ${key}`, { verifier: { model: 'fake/alt', [key]: key === 'permission' ? { '*': 'allow' } : true } }]),
      ['empty entry {}', { verifier: {} }],
      ['unknown role', { 'no-such-agent': { model: 'fake/alt' } }],
      ['non-object entry', { verifier: 'fake/alt' }],
      ['non-object options', { verifier: { options: 'x' } }],
      ['non-string model', { verifier: { model: 42 } }],
      ['empty model', { verifier: { model: '' } }],
      ['model without slash', { verifier: { model: 'alt' } }],
      ['leading whitespace', { verifier: { model: ' fake/alt' } }],
      ['trailing whitespace', { verifier: { model: 'fake/alt ' } }],
      ['empty provider id', { verifier: { model: '/alt' } }],
      ['empty model id', { verifier: { model: 'fake/' } }],
      ['model id starting with slash', { verifier: { model: 'fake//alt' } }],
      ['undeclared provider', { verifier: { model: 'other/alt' } }],
      ['undeclared model', { verifier: { model: 'fake/missing' } }]
    ])('rejects %s', async (_name, agent) => {
      await withAgent(agent);
      await expectBlocked();
    });

    it.each([
      ['models[*].provider.npm outside the allowlist while the parent npm is legal', (c: Record<string, any>) => { c.provider.fake.models.alt = { provider: { npm: 'uninstalled-adapter' } }; }],
      ['models[*].provider.npm of a non-string type', (c: Record<string, any>) => { c.provider.fake.models.alt = { provider: { npm: 7 } }; }],
      ['models[*].provider that is not an object', (c: Record<string, any>) => { c.provider.fake.models.alt = { provider: 'x' }; }],
      ['models[id] null', (c: Record<string, any>) => { c.provider.fake.models.alt = null; }],
      ['models[id] primitive', (c: Record<string, any>) => { c.provider.fake.models.alt = 'x'; }],
      ['models as an array', (c: Record<string, any>) => { c.provider.fake.models = ['alt']; }],
      ['enabled_providers as a string', (c: Record<string, any>) => { c.enabled_providers = 'fake'; }],
      ['disabled_providers with a non-string item', (c: Record<string, any>) => { c.disabled_providers = [1]; }],
      ['whitelist as a number', (c: Record<string, any>) => { c.provider.fake.whitelist = 123; }],
      ['blacklist as an object', (c: Record<string, any>) => { c.provider.fake.blacklist = { alt: true }; }],
      ['provider entry that is not an object', (c: Record<string, any>) => { c.provider.second = 'x'; }],
      ['enabled_providers: [] admits no provider', (c: Record<string, any>) => { c.enabled_providers = []; }],
      ['enabled_providers without the provider', (c: Record<string, any>) => { c.enabled_providers = ['second']; }],
      ['disabled_providers wins even when enabled_providers lists the provider', (c: Record<string, any>) => { c.enabled_providers = ['fake']; c.disabled_providers = ['fake']; }],
      ['whitelist without the model', (c: Record<string, any>) => { c.provider.fake.whitelist = ['model']; }],
      ['whitelist: [] admits no model', (c: Record<string, any>) => { c.provider.fake.whitelist = []; }],
      ['blacklist containing the model', (c: Record<string, any>) => { c.provider.fake.blacklist = ['alt']; }]
    ])('rejects %s', async (_name, patch) => {
      await withAgent({ verifier: { model: 'fake/alt' } }, patch);
      await expectBlocked();
    });

    // Inherited names (not declared) and JSON own keys (declared verbatim) are both refused.
    it.each([
      ['inherited __proto__ provider', '__proto__/x', '{}'],
      ['inherited constructor provider', 'constructor/x', '{}'],
      ['inherited __proto__ model', 'fake/__proto__', '{}'],
      ['inherited constructor model', 'fake/constructor', '{}'],
      ['inherited non-reserved toString model', 'fake/toString', '{}'],
      ['inherited non-reserved hasOwnProperty provider', 'hasOwnProperty/x', '{}'],
      ['own-key __proto__ provider', '__proto__/x', '{"__proto__":{"npm":"@ai-sdk/openai-compatible","models":{"x":{}}}}'],
      ['own-key constructor provider', 'constructor/x', '{"constructor":{"npm":"@ai-sdk/openai-compatible","models":{"x":{}}}}'],
      ['own-key prototype provider', 'prototype/x', '{"prototype":{"models":{"x":{}}}}'],
      ['own-key __proto__ model', 'p/__proto__', '{"p":{"models":{"__proto__":{}}}}'],
      ['own-key constructor model', 'p/constructor', '{"p":{"models":{"constructor":{}}}}']
    ])('rejects reserved name: %s', async (_name, model, extraProviders) => {
      const raw = `{"model":"fake/model","provider":{"fake":{"npm":"@ai-sdk/openai-compatible","models":{"model":{}}},${extraProviders.slice(1, -1) || '"pad":{}'}},` +
        `"agent":{"verifier":{"model":${JSON.stringify(model)}}}}`;
      await writeConfig(raw);
      await expectBlocked();
    });
  });

  describe('load-time adapter and list checks (loadOpenCodeConfig)', () => {
    const load = async (value: unknown) => { await writeConfig(value); return loadOpenCodeConfig(join(dir, 'opencode.json')); };
    it('rejects a model-level adapter outside the allowlist with the specific reason', async () => {
      const c = baseConfig(); c.provider.fake.models.alt = { provider: { npm: 'uninstalled-adapter' } };
      await expect(load(c)).rejects.toThrow(/blocked_configuration: model provider adapter is not in the preinstalled/);
    });
    it('accepts allowlisted provider and model adapters plus well-formed lists', async () => {
      const c = baseConfig(); c.provider.fake.models.alt = { provider: { npm: '@ai-sdk/anthropic' } };
      c.provider.fake.whitelist = ['alt']; c.provider.fake.blacklist = []; c.enabled_providers = []; c.disabled_providers = ['x'];
      await expect(load(c)).resolves.toMatchObject({ config: { model: 'fake/model' } });
    });
    it.each([
      ['provider not an object', (c: Record<string, any>) => { c.provider = []; }],
      ['enabled_providers empty-string item', (c: Record<string, any>) => { c.enabled_providers = ['']; }],
      ['models[id] null', (c: Record<string, any>) => { c.provider.fake.models.alt = null; }],
      ['whitelist not an array', (c: Record<string, any>) => { c.provider.fake.whitelist = 'alt'; }]
    ])('rejects %s', async (_name, patch) => {
      const c = baseConfig(); patch(c);
      await expect(load(c)).rejects.toThrow(/blocked_configuration/);
    });
  });

  describe('model evidence layers stay separate', () => {
    it('keeps agents: [] from the engine instead of inventing entries from configuredAgentModels', async () => {
      await withAgent({ verifier: { model: 'fake/alt' } });
      expect(await run()).toMatchObject({ code: 0 });
      const inventory = await json('evidence/inventory.json');
      expect(inventory.agents).toEqual([]);
      expect(inventory.configuredAgentModels).toEqual({ verifier: 'fake/alt' });
    });
    it('keeps an engine-listed agent model that differs from the configured override, without overwriting either', async () => {
      const listed = { name: 'verifier', mode: 'subagent', model: { providerID: 'fake', modelID: 'model' } };
      agentsData = [listed, { name: 'coordinator', mode: 'primary' }];
      await withAgent({ verifier: { model: 'fake/alt' } });
      expect(await run()).toMatchObject({ code: 0 });
      const inventory = await json('evidence/inventory.json');
      expect(inventory.agents).toEqual(agentsData);
      expect(inventory.configuredAgentModels).toEqual({ verifier: 'fake/alt' });
      const event = (await json('state/run.json')).timeline.find((e: { event: string }) => e.event === 'inventory');
      expect(event.detail.agents).toEqual([{ name: 'verifier', mode: 'subagent', model: listed.model }, { name: 'coordinator', mode: 'primary' }]);
      expect(event.detail.configuredAgentModels).toEqual({ verifier: 'fake/alt' });
    });
    it('records admission-time observedProvider/observedModel, refuses a call without provider/model, without changing the plugin reply', async () => {
      await withAgent({ verifier: { model: 'fake/alt' } });
      expect(await run()).toMatchObject({ code: 0 });
      const records = await json('evidence/admissions.json');
      const admissions = records.filter((r: { allow: boolean }) => r.allow);
      expect(admissions.length).toBeGreaterThanOrEqual(2);
      expect(admissions[0].detail).toMatchObject({ observedProvider: 'fake', observedModel: 'model', role: 'coordinator' });
      expect(admissions[1].detail).toMatchObject({ observedProvider: 'fake', observedModel: 'model', role: 'coordinator' });
      // Absent provider/model: no admission and no invented model; the refusal records exactly what was sent.
      expect((rawAdmission as { error: string }).error).toMatch(/^denied: model not allowed/);
      const refused = records.filter((r: { allow: boolean }) => !r.allow);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ op: 'model.call', reason: 'denied: model not allowed' });
      expect(JSON.parse(refused[0].detail.error)).toEqual({ provider: '', model: null });
      const audit = (await json('evidence/control-audit.json')).filter((r: { op: string; allow: boolean }) => r.op === 'model.call' && r.allow);
      expect(audit.map((r: { detail: unknown }) => r.detail)).toEqual(admissions.map((r: { detail: unknown }) => r.detail));
      const reply = (rawExplicit as { result: Record<string, unknown> }).result;
      expect(Object.keys(reply).sort()).toEqual(['admitNo', 'maxOutputTokens', 'role']);
      expect(admissions[1].detail).toEqual({ ...reply, hostProjectionBytes: 0, observedProvider: 'fake', observedModel: 'model' });
    });
  });

  describe('mergeAgentOptions contract', () => {
    const agents = new Set(['verifier']);
    const allowlist = { provider: { p: { models: { m: {} } } } };
    it('returns empty effective/models and no agent when runtime agent is absent', () => {
      expect(mergeAgentOptions(undefined, { verifier: { options: { a: 1 } } }, agents, allowlist)).toEqual({ effective: {}, models: {} });
    });
    it('rejects a model when no allowlist is provided', () => {
      expect(() => mergeAgentOptions({ verifier: { model: 'p/m' } }, {}, agents)).toThrow(/blocked_configuration/);
    });
    it('model-only override does not add an options key or an effective entry', () => {
      const merged = mergeAgentOptions({ verifier: { model: 'p/m' } }, { verifier: { description: 'kept', options: { a: 1 } } }, agents, allowlist);
      expect(merged).toEqual({ agent: { verifier: { description: 'kept', options: { a: 1 }, model: 'p/m' } }, effective: {}, models: { verifier: 'p/m' } });
    });
  });

  describe('post-run learning stays on the top-level model', () => {
    it('forwards disabled_providers to the learning config and ignores agent.<role>.model', async () => {
      const root = mkdtempSync(join(tmpdir(), 'mvp2-learning-')), store = new ExperienceStore(join(root, 'memory.sqlite'));
      try {
        const e = store.saveDraft({ run_id: 'A', challenge_id: 'X', outcome: 'unknown', outcome_ref: ['unknown receipt'], end_reason: 'completed', input: { sources: [], experience_refs: [] } });
        let learningConfig: Sent | undefined;
        fake.start.mockImplementation(async (input: { config: Sent }) => { learningConfig = input.config; throw new Error('stop after capturing learning config'); });
        await learnEpisodes({ store, episodes: [e], directory: join(root, 'learning'), environment: {}, budget: { maxObservableTokens: 20000, wallClockMs: 3000 },
          config: { model: 'fake/model', provider: { fake: { models: { model: {}, alt: {} } } }, disabled_providers: ['unused'], agent: { verifier: { model: 'fake/alt' } } } as never });
        expect(learningConfig).toBeDefined();
        expect(providerRules(learningConfig!)).toEqual([{ action: 'provider.use', resource: 'unused', effect: 'deny' }]);
        expect(learningConfig).not.toHaveProperty('disabled_providers');
        expect(learningConfig!.model).toBe('fake/model');
        expect(learningConfig).not.toHaveProperty('small_model');
        expect(JSON.stringify(learningConfig!.agents)).not.toContain('fake/alt');
      } finally { store.close(); await rm(root, { recursive: true, force: true }); }
    });
  });
});

describe('V20 §4.1: product auto-compaction config', () => {
  const expected = { auto: true, background: false, buffer: '25%', keep: { tokens: 15_000 } };

  it('ships the engine compaction block and nothing in the launch path overrides it', async () => {
    const product = readProductConfig() as unknown as { compaction?: unknown };
    expect(product.compaction).toEqual(expected);
    const { toV2ServerConfig, applyModelReliabilityToConfig, translateExternalConfig } = await import('../../packages/opencode-bridge/src/v2-config.js');
    const translated = translateExternalConfig({ model: 'p/m', provider: { p: { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:K}', baseURL: 'http://127.0.0.1:1' }, models: { m: { limit: { context: 1000, output: 100 } } } } } } as never);
    const built = toV2ServerConfig({ external: translated.v2, base: { compaction: product.compaction, update: 'disable' } });
    expect(built.config.compaction).toEqual(expected);
    const reliable = applyModelReliabilityToConfig(built.config, { modelRequestTimeoutMs: 5000 });
    expect(reliable.compaction).toEqual(expected);
    expect(() => assertV2ConfigStrict(reliable)).not.toThrow();
  });

  it('keeps the episode-learning engine on manual compaction', () => {
    const source = readFileSync(new URL('../../apps/launcher/src/episode-learning.ts', import.meta.url), 'utf8');
    expect(source).toContain('compaction:{auto:false}');
  });
});
