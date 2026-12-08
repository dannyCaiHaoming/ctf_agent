import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCtfAgentHooks } from '../../apps/opencode-plugin/src/index.js';

// MVP-2 #2: optional runtime `agent.<role>.model`, load-time adapter/list checks, and three separate model evidence layers.
const fake = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fake.start }));
import { launch, mergeAgentOptions } from '../../apps/launcher/src/launch.js';
import { learnEpisodes } from '../../apps/launcher/src/episode-learning.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { loadOpenCodeConfig } from '../../packages/opencode-bridge/src/server.js';

type Sent = { plugin: Array<[string, { controlUrl: string; controlToken: string }]>; agent?: Record<string, Record<string, unknown>> } & Record<string, unknown>;
const SECRET = 'fictional-mvp2-model-key-0123456789';
const SLASH_MODEL = 'volcengine/deepseek-v4.1-flash';
let dir: string;
let sent: Sent;
let agentsData: unknown[];
let rawAdmission: unknown;
const msg = (sessionID: string) => ({ info: { id: `msg-${sessionID}`, sessionID, role: 'assistant', agent: 'coordinator',
  tokens: { input: 400, output: 150, reasoning: 50 }, parentID: `user-${sessionID}`, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'done' }] });
const user = (id: string) => ({ info: { id: `user-${id}`, role: 'user', time: { created: 1 } },
  parts: id === 'root' ? [{ type: 'tool', tool: 'task', callID: 'dispatch', state: { metadata: { sessionId: 'child' } } }] : [] });
const makeClient = () => ({ app: { agents: async () => ({ data: agentsData }), skills: async () => ({ data: [] }) }, session: {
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
const productAgents = async () => JSON.parse(await readFile(join(process.cwd(), 'product/opencode/opencode.json'), 'utf8')).agent;

beforeEach(async () => {
  dir = realpathSync(await mkdtemp(join(tmpdir(), 'mvp2-agent-models-')));
  agentsData = []; rawAdmission = undefined;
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
    const opts = sent.plugin[0]![1];
    const hooks = createCtfAgentHooks({ ...opts, tools: [] });
    const post = (operation: string, input: unknown) => fetch(opts.controlUrl, { method: 'POST', headers: { authorization: `Bearer ${opts.controlToken}` },
      body: JSON.stringify({ sessionID: rootId, operation, input }) });
    await hooks['chat.params']!({ sessionID: rootId, agent: 'coordinator', model: { providerID: 'fake', id: 'model' } } as never, { maxOutputTokens: 1000 } as never);
    // A model.call that carries no provider/model: the audit must record null rather than a configured or default model.
    rawAdmission = await (await post('model.call', { agent: 'coordinator', provider: '', requestMessageIDs: [], contextDeliveries: [] })).json();
    await post('tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'offline' } });
    await hooks['tool.execute.before']!({ sessionID: rootId, tool: 'task', callID: 'dispatch' }, { args: { subagent_type: 'domain-solver' } });
    await hooks['chat.message']!({ sessionID: 'child', agent: 'domain-solver' } as never, {} as never);
    await hooks['tool.execute.after']!({ sessionID: rootId, tool: 'task', callID: 'dispatch', args: {} }, { title: 'done', output: 'native terminal', metadata: { parentSessionId: rootId, sessionId: 'child' } });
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
    expect(sent.agent!['recovery-critic']).toEqual({ ...base['recovery-critic'], model: 'fake/alt' });
    expect(sent.agent!['recovery-critic']).not.toHaveProperty('options', {});
    expect(sent.agent!.coordinator).toEqual(base.coordinator);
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
    expect(sent.agent!['domain-solver']).toEqual({ ...base['domain-solver'], options: { ...base['domain-solver']?.options, reasoningEffort: 'low' }, model: `volcano-plan/${SLASH_MODEL}` });
    const state = await json('state/run.json');
    expect(state.configuredAgentModels).toEqual({ 'domain-solver': `volcano-plan/${SLASH_MODEL}` });
    expect(state.agentOptions).toEqual({ 'domain-solver': { reasoningEffort: 'low' } });
  });
  it('different roles may use two different declared providers', async () => {
    await withAgent({ verifier: { model: 'second/m2' }, 'recovery-critic': { model: 'fake/alt' } }, c => {
      c.provider.second = { npm: '@ai-sdk/anthropic', models: { m2: {} } };
    });
    expect(await run()).toMatchObject({ code: 0 });
    expect(sent.agent!.verifier!.model).toBe('second/m2');
    expect(sent.agent!['recovery-critic']!.model).toBe('fake/alt');
    expect((await json('state/run.json')).configuredAgentModels).toEqual({ verifier: 'second/m2', 'recovery-critic': 'fake/alt' });
  });
  it('without runtime agent: product agents unchanged, configuredAgentModels and agentOptions are empty', async () => {
    expect(await run()).toMatchObject({ code: 0 });
    expect(sent.agent).toEqual(await productAgents());
    const state = await json('state/run.json');
    expect(state.configuredAgentModels).toEqual({});
    expect(state.agentOptions).toEqual({});
    expect((await json('evidence/inventory.json')).configuredAgentModels).toEqual({});
  });
  it('omitted enabled_providers admits any declared provider; a listed one is forwarded unchanged', async () => {
    await withAgent({ verifier: { model: 'fake/alt' } }, c => { c.enabled_providers = ['fake']; });
    expect(await run()).toMatchObject({ code: 0 });
    expect(sent.enabled_providers).toEqual(['fake']);
    expect(sent).not.toHaveProperty('disabled_providers');
  });
  it('a legal disabled_providers is forwarded to the solve config', async () => {
    await withAgent({ verifier: { model: 'fake/alt' } }, c => { c.disabled_providers = ['unused']; });
    expect(await run()).toMatchObject({ code: 0 });
    expect(sent.disabled_providers).toEqual(['unused']);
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
  it('records admission-time observedProvider/observedModel, null when absent, without changing the plugin reply', async () => {
    await withAgent({ verifier: { model: 'fake/alt' } });
    expect(await run()).toMatchObject({ code: 0 });
    const admissions = (await json('evidence/admissions.json')).filter((r: { allow: boolean }) => r.allow);
    expect(admissions.length).toBeGreaterThanOrEqual(2);
    expect(admissions[0].detail).toMatchObject({ observedProvider: 'fake', observedModel: 'model', role: 'coordinator' });
    expect(admissions[1].detail).toMatchObject({ observedProvider: null, observedModel: null, role: 'coordinator' });
    const audit = (await json('evidence/control-audit.json')).filter((r: { op: string; allow: boolean }) => r.op === 'model.call' && r.allow);
    expect(audit.map((r: { detail: unknown }) => r.detail)).toEqual(admissions.map((r: { detail: unknown }) => r.detail));
    const reply = (rawAdmission as { result: Record<string, unknown> }).result;
    expect(Object.keys(reply).sort()).toEqual(['admitNo', 'maxOutputTokens', 'role']);
    expect(admissions[1].detail).toEqual({ ...reply, observedProvider: null, observedModel: null });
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
      expect(learningConfig!.disabled_providers).toEqual(['unused']);
      expect(learningConfig!.model).toBe('fake/model');
      expect(learningConfig!.small_model).toBe('fake/model');
      expect(JSON.stringify(learningConfig!.agent)).not.toContain('fake/alt');
    } finally { store.close(); await rm(root, { recursive: true, force: true }); }
  });
});
