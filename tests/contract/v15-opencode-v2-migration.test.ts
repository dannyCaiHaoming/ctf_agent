import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import {
  ALLOWED_ADAPTERS, EXTERNAL_TOP_LEVEL_KEYS, PROVIDER_TIMER_MAX_MS, RESERVED_KEYS, applyModelReliabilityToConfig,
  assertV2ConfigStrict, blocked, computeEffectiveAllowedModels, formatModelRef, isModelAllowedByConfig, isProviderAllowedByPolicies,
  isProviderTimer, loadOpenCodeConfig, lookupDeclaredModel, ownEntry, parseModelRef, scanExternalDocument, toV2ServerConfig,
  translateAgent, translateExternalConfig, type V2Config
} from '../../packages/opencode-bridge/src/v2-config.js';
import {
  PaginationError, extractTextContent, normalizeV2Content, normalizeV2Error, normalizeV2Messages, paginateAll, wrapV2Client,
  type RawOpenCodeClient
} from '../../packages/opencode-bridge/src/v2-client.js';
import { OPENCODE_RUNTIME_VERSION, parseOpenCodeVersion } from '../../packages/opencode-bridge/src/server.js';
import defaultPluginModule, {
  MANAGED_TOOL_DESCRIPTIONS, MANAGED_TOOL_NAMES, STRICT_TOOLS, createCtfAgentController, managedToolId, managedToolSchema,
  pluginId, pluginModule, strictStruct, type CanonicalMessage, type RequestMessageView, type ToolAfterEvent, type ToolContent
} from '../../apps/opencode-plugin/src/index.js';
import { configDigest, extractDisabledRoles, mergeAgentOptions, applyStaticAnalystOptIn } from '../../apps/launcher/src/launch.js';
import { learningServerConfig, modelOutputLimit, learnEpisodes } from '../../apps/launcher/src/episode-learning.js';
import { ControlService, MANAGED_TOOLS, normalizeNativeToolArgs, parseCompletionNotice } from '../../apps/launcher/src/control-service.js';
import { classifyRootResult } from '../../apps/launcher/src/root-result.js';
import { ModelReliabilityTracker, TOOL_CALL_DELTA } from '../../apps/launcher/src/model-reliability.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import {
  CONTROL_TOKEN, CONTROL_URL, DEFAULT_MESSAGE_ID, DEFAULT_MODEL, acceptsArgs, backgroundResult, contentText, createPluginHarness,
  decodeArgs, denied, hostPluginOptions, mockControl, nestedShape, readProductConfig, agentPermission, requiredKeys, schemaKeys,
  settle, type PluginHarness
} from './helpers/v2-plugin-test-harness.js';

const startMock = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: startMock.start }));

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const ADMIT = { maxOutputTokens: 100, admitNo: 1 };
const MODEL = { providerID: 'p', id: 'm' };

const cleanups: Array<() => unknown> = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
beforeEach(() => { startMock.start.mockReset(); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred<T = void>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const minimalExternal = (over: Record<string, unknown> = {}) => ({
  model: 'p/m',
  providers: { p: { package: '@ai-sdk/openai-compatible', settings: { apiKey: '{env:V15_TEST_KEY}', baseURL: 'http://127.0.0.1:1/v1' }, models: { m: { name: 'M' } } } },
  ...over
});
const withEnv = <T>(vars: Record<string, string>, run: () => Promise<T> | T): Promise<T> | T => {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) { saved.set(key, process.env[key]); process.env[key] = value; }
  const restore = () => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
  try { const result = run(); return result instanceof Promise ? result.finally(restore) : (restore(), result); }
  catch (error) { restore(); throw error; }
};

function rawClient(impl: Record<string, (...args: any[]) => any> = {}) {
  const calls = new Map<string, any[][]>();
  const fn = (key: string, fallback: (...args: any[]) => any) => vi.fn(async (...args: any[]) => {
    const list = calls.get(key) ?? [];
    list.push(args); calls.set(key, list);
    const custom = impl[key];
    return custom ? custom(...args) : fallback(...args);
  });
  const raw: any = {
    agent: { list: fn('agent.list', () => ({ data: [] })) },
    skill: { list: fn('skill.list', () => ({ data: [] })) },
    message: { list: fn('message.list', () => ({ data: [], cursor: { next: null } })) },
    session: {
      create: fn('session.create', (input: any) => ({ id: 's1', ...input })),
      get: fn('session.get', ({ sessionID }: any) => ({ id: sessionID })),
      list: fn('session.list', () => ({ data: [], cursor: { next: null } })),
      active: fn('session.active', () => ({})),
      inbox: { list: fn('session.inbox.list', () => []) },
      switchAgent: fn('session.switchAgent', () => ({})),
      prompt: fn('session.prompt', () => ({})),
      synthetic: fn('session.synthetic', () => ({})),
      interrupt: fn('session.interrupt', () => ({ interrupted: true }))
    }
  };
  return { raw: raw as RawOpenCodeClient, calls: (key: string) => calls.get(key) ?? [] };
}

const user = (id: string, text = 'go', time = 1) => ({ id, type: 'user', text, time: { created: time } });
const synthetic = (id: string, text: string, time = 1) => ({ id, type: 'synthetic', text, time: { created: time } });
const assistant = (id: string, over: Record<string, unknown> = {}) => ({ id, type: 'assistant', agent: 'coordinator', finish: 'stop', content: [{ type: 'text', text: 'done' }], time: { created: 2, completed: 3 }, ...over });

// -----------------------------------------------------------------------------------------------------------------
// 1. Config
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 1: config translation, examples and strictness', () => {
  it('translates all 10 v1→v2 settings without loss and builds a strict v2 config', () => {
    const translated = translateExternalConfig({
      model: 'p/m',
      provider: {
        p: {
          npm: '@ai-sdk/openai-compatible', name: 'Provider',
          options: { apiKey: '{env:V15_TEST_KEY}', baseURL: 'http://127.0.0.1:1/v1' },
          models: {
            m: {
              id: 'm', provider: { npm: '@ai-sdk/anthropic' }, reasoning: true, tool_call: false,
              interleaved: { field: 'reasoning_content' }, name: 'Model', limit: { context: 1000, output: 100 }
            }
          }
        }
      },
      agent: { 'domain-solver': { options: { temperature: 0.2 }, prompt: 'system text', disable: false } }
    });
    expect(translated.v2.providers.p).toMatchObject({
      package: '@ai-sdk/openai-compatible', name: 'Provider',
      settings: { apiKey: '{env:V15_TEST_KEY}', baseURL: 'http://127.0.0.1:1/v1' },
      models: { m: {
        package: '@ai-sdk/anthropic', modelID: 'm',
        capabilities: { reasoning: { supported: true }, tools: false },
        compatibility: { reasoningField: 'reasoning_content' },
        name: 'Model', limit: { context: 1000, output: 100 }
      } }
    });
    expect(translated.v2.agents['domain-solver']).toEqual({
      request: { body: { temperature: 0.2 } }, system: 'system text', disabled: false
    });
    const built = toV2ServerConfig({ external: translated.v2, agents: translated.v2.agents, base: { update: 'disable', websearch: false } });
    expect(built.config).toMatchObject({ model: 'p/m', update: 'disable', websearch: false, agents: translated.v2.agents });
    expect(() => assertV2ConfigStrict(built.config)).not.toThrow();
  });

  it.each([
    'config/opencode.volcano-plan.example.json', 'config/opencode.volcano-coding.example.json',
    'config/opencode.deepseek.example.json', 'config/opencode.m1.example.json'
  ])('loads and strictly validates %s with fake environment values and no network', async relative => {
    const path = join(REPO, relative);
    const raw = readFileSync(path, 'utf8');
    const envNames = [...new Set([...raw.matchAll(/\{env:([A-Z_][A-Z0-9_]*)\}/g)].map(m => m[1]!))];
    const fake = Object.fromEntries(envNames.map(name => [name, `synthetic-${name.toLowerCase()}-0123456789`]));
    await withEnv(fake, async () => {
      const loaded = await loadOpenCodeConfig(path);
      expect(Object.keys(loaded.environment).sort()).toEqual([...envNames].sort());
      expect(loaded.secrets.sort()).toEqual(Object.values(fake).sort());
      expect(() => assertV2ConfigStrict(loaded.v2)).not.toThrow();
      const built = toV2ServerConfig({ external: loaded.v2, agents: loaded.v2.agents });
      expect(() => assertV2ConfigStrict(built.config)).not.toThrow();
      expect(built.config.model).toBe(loaded.v2.model);
    });
  });

  it('assertV2ConfigStrict recursively refuses unknown keys at every emitted level', () => {
    const valid: V2Config = {
      model: 'p/m',
      providers: { p: { package: '@ai-sdk/openai-compatible', settings: { timeout: 1000 }, models: { m: { name: 'M', capabilities: { reasoning: { supported: true } }, limit: { context: 1, output: 1 } } } } },
      agents: { coordinator: { mode: 'primary', description: 'd', request: { body: { temperature: 0.1 } }, permissions: [{ action: '*', resource: '*', effect: 'deny' }] } },
      policies: [{ action: 'provider.use', resource: '*', effect: 'allow' }],
      permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      plugins: [{ package: '/plugin', options: { controlUrl: 'http://127.0.0.1:1/control' } }],
      compaction: { auto: false, keep: { tokens: 0 } },
      tool_output: { max_lines: 1, max_bytes: 1 },
      watcher: { ignore: [] }, skills: ['/skills'], instructions: [], update: 'disable', share: 'disabled', snapshots: false,
      lsp: false, formatter: false, websearch: false
    };
    expect(() => assertV2ConfigStrict(valid)).not.toThrow();
    const bad: Array<[string, unknown]> = [
      ['top', { model: 'p/m', extra: 1 }],
      ['provider', { model: 'p/m', providers: { p: { package: '@ai-sdk/openai-compatible', extra: 1 } } }],
      ['model', { model: 'p/m', providers: { p: { models: { m: { name: 'M', extra: 1 } } } } }],
      ['agent', { model: 'p/m', agents: { coordinator: { description: 'd', extra: 1 } } }],
      ['permission rule', { model: 'p/m', permissions: [{ action: '*', resource: '*', effect: 'allow', extra: 1 }] }],
      ['policy rule', { model: 'p/m', policies: [{ action: 'provider.use', resource: '*', effect: 'allow', extra: 1 }] }],
      ['plugin', { model: 'p/m', plugins: [{ package: '/p', options: {}, extra: 1 }] }],
      ['compaction', { model: 'p/m', compaction: { auto: false, extra: 1 } }],
      ['tool_output', { model: 'p/m', tool_output: { max_lines: 1, extra: 1 } }],
      ['watcher', { model: 'p/m', watcher: { ignore: [], extra: 1 } }],
      ['unvalidated top-level mcp', { model: 'p/m', mcp: {} }],
      ['skills type', { model: 'p/m', skills: 'nope' }]
    ];
    for (const [name, value] of bad) expect(() => assertV2ConfigStrict(value), name).toThrow(/blocked_configuration/);
  });

  it('refuses synonym conflicts instead of silently choosing one', () => {
    const conflict = (doc: unknown, pattern: RegExp) => expect(() => translateExternalConfig(doc), JSON.stringify(doc)).toThrow(pattern);
    const provider = (entry: Record<string, unknown>) => minimalExternal({ providers: { p: entry } });
    conflict(minimalExternal({ providers: { p: { package: '@ai-sdk/openai-compatible' } }, provider: { p: { npm: '@ai-sdk/anthropic' } } }), /disagree/);
    conflict(minimalExternal({ agents: { coordinator: { system: 'a' } }, agent: { coordinator: { prompt: 'b' } } }), /disagree/);
    conflict(provider({ package: '@ai-sdk/openai-compatible', npm: '@ai-sdk/anthropic' }), /disagree/);
    conflict(provider({ settings: { timeout: 1 }, options: { timeout: 2 } }), /disagree/);
    conflict(provider({ models: { m: { package: '@ai-sdk/anthropic', provider: { npm: '@ai-sdk/openai-compatible' } } } }), /disagree/);
    conflict(provider({ models: { m: { modelID: 'a', id: 'b' } } }), /disagree/);
    conflict(provider({ models: { m: { reasoning: true, capabilities: { reasoning: { supported: false } } } } }), /disagree/);
    conflict(provider({ models: { m: { tool_call: true, capabilities: { tools: false } } } }), /disagree/);
    conflict(provider({ models: { m: { interleaved: { field: 'a' }, compatibility: { reasoningField: 'b' } } } }), /disagree/);
    conflict(minimalExternal({ agents: { coordinator: { request: { body: { temperature: 0.1 } }, options: { temperature: 0.2 } } } }), /disagree/);
    conflict(minimalExternal({ agents: { coordinator: { system: 'a', prompt: 'b' } } }), /disagree/);
    conflict(minimalExternal({ agents: { coordinator: { disabled: true, disable: false } } }), /disagree/);
    // Identical synonyms merge cleanly.
    expect(() => translateExternalConfig(minimalExternal({
      providers: { p: { package: '@ai-sdk/openai-compatible', npm: '@ai-sdk/openai-compatible', settings: { timeout: 1 }, options: { timeout: 1 } } },
      agents: { coordinator: { system: 'same', prompt: 'same', disabled: true, disable: true } }
    }))).not.toThrow();
  });

  it('keeps native provider policies in last-match-wins order and lets disabled_providers always win', () => {
    const base = {
      model: 'deepseek/x',
      providers: {
        deepseek: { package: '@ai-sdk/openai-compatible', models: { x: {} } },
        other: { package: '@ai-sdk/openai-compatible', models: { x: {} } }
      },
      policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'deepseek', effect: 'allow' }]
    };
    const open = translateExternalConfig(base);
    expect(open.v2.policies).toEqual([
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'deepseek', effect: 'allow' }
    ]);
    expect(isProviderAllowedByPolicies(open.v2.policies, 'deepseek')).toBe(true);
    expect(isProviderAllowedByPolicies(open.v2.policies, 'other')).toBe(false);
    expect(isModelAllowedByConfig(open.effectiveAllowedModels, 'deepseek/x')).toBe(true);
    const disabled = translateExternalConfig({ ...base, disabled_providers: ['deepseek'] });
    expect(disabled.v2.policies.at(-1)).toEqual({ action: 'provider.use', resource: 'deepseek', effect: 'deny' });
    expect(isProviderAllowedByPolicies(disabled.v2.policies, 'deepseek')).toBe(false);
    expect(isModelAllowedByConfig(disabled.effectiveAllowedModels, 'deepseek/x')).toBe(false);
    const none = translateExternalConfig({ ...base, policies: [], enabled_providers: [] });
    expect(none.v2.policies).toEqual([{ action: 'provider.use', resource: '*', effect: 'deny' }]);
    expect(isModelAllowedByConfig(none.effectiveAllowedModels, 'deepseek/x')).toBe(false);
    const enabledDisabled = translateExternalConfig({ ...base, policies: [], enabled_providers: ['deepseek'], disabled_providers: ['deepseek'] });
    expect(isProviderAllowedByPolicies(enabledDisabled.v2.policies, 'deepseek')).toBe(false);
  });

  it('validates provider timers and applies reliability overrides to both v2 settings and legacy options without mutating input', () => {
    for (const ok of [false, 1, PROVIDER_TIMER_MAX_MS]) expect(isProviderTimer(ok)).toBe(true);
    for (const bad of [true, 0, -1, 1.5, PROVIDER_TIMER_MAX_MS + 1, '10']) expect(isProviderTimer(bad)).toBe(false);
    const config = {
      providers: { p: { settings: { timeout: 100, apiKey: '{env:K}' } } },
      provider: { q: { options: { chunkTimeout: 200 } } }
    };
    const applied = applyModelReliabilityToConfig(config, { modelRequestTimeoutMs: 1234, modelHeaderTimeoutMs: 2345, modelStreamIdleTimeoutMs: 3456 });
    expect(applied.providers.p.settings).toMatchObject({ timeout: 1234, headerTimeout: 2345, chunkTimeout: 3456, apiKey: '{env:K}' });
    expect(applied.provider.q.options).toMatchObject({ chunkTimeout: 3456, timeout: 1234, headerTimeout: 2345 });
    expect(config.providers.p.settings).toEqual({ timeout: 100, apiKey: '{env:K}' });
    expect(() => applyModelReliabilityToConfig(config, { modelRequestTimeoutMs: 0 })).toThrow(/blocked_configuration/);
    expect(() => applyModelReliabilityToConfig({ providers: { p: { settings: { timeout: 0 } } } }, undefined)).toThrow(/blocked_configuration/);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 2. Security validation
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 2: security admission, model refs and config digest', () => {
  it('accepts only the preinstalled adapters at both provider and model layers', () => {
    for (const adapter of ALLOWED_ADAPTERS) {
      expect(() => translateExternalConfig({ model: 'p/m', providers: { p: { package: adapter, models: { m: {} } } } })).not.toThrow();
      expect(() => translateExternalConfig({ model: 'p/m', providers: { p: { package: '@ai-sdk/openai-compatible', models: { m: { package: adapter } } } } })).not.toThrow();
      expect(() => translateExternalConfig({ model: 'p/m', provider: { p: { npm: adapter, models: { m: {} } } } })).not.toThrow();
      expect(() => translateExternalConfig({ model: 'p/m', provider: { p: { npm: '@ai-sdk/openai-compatible', models: { m: { provider: { npm: adapter } } } } } })).not.toThrow();
    }
    expect(() => translateExternalConfig(minimalExternal({ providers: { p: { package: '@ai-sdk/unknown', models: { m: {} } } } }))).toThrow(/preinstalled/);
    expect(() => translateExternalConfig(minimalExternal({ providers: { p: { package: '@ai-sdk/openai-compatible', models: { m: { package: '@ai-sdk/unknown' } } } } }))).toThrow(/preinstalled/);
    expect(() => translateExternalConfig(minimalExternal({ provider: { p: { npm: 'uninstalled', models: { m: {} } } } }))).toThrow(/preinstalled/);
  });

  it('uses own, non-reserved keys and refuses toString/hasOwnProperty/__proto__/constructor/prototype', () => {
    expect(ownEntry({}, 'toString')).toBeUndefined();
    expect(ownEntry({}, 'hasOwnProperty')).toBeUndefined();
    expect(ownEntry(JSON.parse('{"__proto__":1}'), '__proto__')).toBeUndefined();
    expect(ownEntry({ constructor: 1 }, 'constructor')).toBeUndefined();
    const declared = { provider: { p: { models: { m: {} } } } };
    expect(lookupDeclaredModel(declared, 'p/m')?.model).toEqual({});
    expect(lookupDeclaredModel(declared, 'p/toString')).toBeUndefined();
    expect(lookupDeclaredModel(declared, 'p/hasOwnProperty')).toBeUndefined();
    for (const ref of ['__proto__/m', 'constructor/m', 'prototype/m', 'p/__proto__', 'p/constructor', 'p/prototype']) {
      expect(() => lookupDeclaredModel(declared, ref), ref).toThrow(/blocked_configuration/);
    }
    const ownProto = JSON.parse('{"model":"p/m","providers":{"p":{"package":"@ai-sdk/openai-compatible","models":{"m":{}}},"__proto__":{"package":"@ai-sdk/openai-compatible","models":{"m":{}}}}}');
    expect(() => translateExternalConfig(ownProto)).toThrow(/reserved/);
    const ownModelProto = JSON.parse('{"model":"p/m","providers":{"p":{"package":"@ai-sdk/openai-compatible","models":{"m":{},"__proto__":{}}}}}');
    expect(() => translateExternalConfig(ownModelProto)).toThrow(/reserved/);
    const product = readProductConfig();
    const baseAgents = { 'domain-solver': product.agents['domain-solver'] };
    for (const model of ['p/toString', 'p/hasOwnProperty', 'p/__proto__', '__proto__/m', 'constructor/m']) {
      expect(() => mergeAgentOptions({ 'domain-solver': { model } }, baseAgents, new Set(['domain-solver']), {
        config: { provider: { p: { npm: '@ai-sdk/openai-compatible', models: { m: {} } } } }
      }), model).toThrow(/blocked_configuration/);
    }
  });

  it('parses provider/model with internal slashes and #variant, and rejects malformed refs', () => {
    expect(parseModelRef('volcano-plan/volcengine/deepseek-v4.1-flash#max')).toEqual({ providerID: 'volcano-plan', modelID: 'volcengine/deepseek-v4.1-flash', variant: 'max' });
    expect(parseModelRef({ providerID: 'p', model: 'a/b', variant: 'high' })).toEqual({ providerID: 'p', modelID: 'a/b', variant: 'high' });
    expect(formatModelRef({ providerID: 'p', modelID: 'a/b', variant: 'high' })).toBe('p/a/b#high');
    const config = { providers: { p: { models: { 'a/b': { limit: { output: 1234 } } } } } };
    expect(lookupDeclaredModel(config, 'p/a/b#variant')?.model).toMatchObject({ limit: { output: 1234 } });
    expect(modelOutputLimit({ model: 'p/a/b#variant', ...config })).toBe(1234);
    for (const bad of ['', 'p', 'p/', '/m', ' p/m', 'p/m ', 'p/m#', 'p/m#a#b', 'p//m', 'p/a//b', { providerID: 'p', model: 'm', variant: '' }, { providerID: 'p', model: 'm', extra: 1 }]) {
      expect(() => parseModelRef(bad), JSON.stringify(bad)).toThrow(/blocked_configuration/);
    }
    expect(() => parseModelRef('__proto__/m')).toThrow(/reserved/);
    expect(() => parseModelRef('p/__proto__')).toThrow(/reserved/);
  });

  it('treats enabled_providers: [] and empty whitelists as admitting nothing', () => {
    const emptyEnabled = translateExternalConfig(minimalExternal({ enabled_providers: [] }));
    expect(isModelAllowedByConfig(emptyEnabled.effectiveAllowedModels, 'p/m')).toBe(false);
    const whitelist = translateExternalConfig(minimalExternal({ providers: { p: { package: '@ai-sdk/openai-compatible', whitelist: [], models: { m: {} } } } }));
    expect(isModelAllowedByConfig(whitelist.effectiveAllowedModels, 'p/m')).toBe(false);
    expect(whitelist.v2.providers?.p?.models?.m?.disabled).toBe(true);
    const blacklist = translateExternalConfig(minimalExternal({ providers: { p: { package: '@ai-sdk/openai-compatible', blacklist: ['m'], models: { m: {}, n: {} } } } }));
    expect(isModelAllowedByConfig(blacklist.effectiveAllowedModels, 'p/m')).toBe(false);
    expect(isModelAllowedByConfig(blacklist.effectiveAllowedModels, 'p/n')).toBe(true);
    expect(blacklist.v2.providers?.p?.models?.m?.disabled).toBe(true);
    const product = readProductConfig();
    expect(() => mergeAgentOptions({ 'domain-solver': { model: 'p/m' } }, { 'domain-solver': product.agents['domain-solver'] }, new Set(['domain-solver']), {
      config: minimalExternal({ enabled_providers: [] }), effectiveAllowedModels: emptyEnabled.effectiveAllowedModels
    })).toThrow(/blocked_configuration/);
  });

  it('refuses external policies other than provider.use and host-owned agent keys', () => {
    for (const action of ['skill.use', 'plugin.use', 'tool.use', 'mcp.use', 'websearch.use', 'integration.connect', 'experimental.tool.auto']) {
      expect(() => translateExternalConfig(minimalExternal({ policies: [{ action, resource: '*', effect: 'deny' }] })), action).toThrow(/external policies may only use provider.use/);
    }
    for (const bad of [
      [{ action: 'provider.use', resource: '', effect: 'deny' }],
      [{ action: 'provider.use', resource: '*', effect: 'ask' }],
      [{ action: 'provider.use', resource: '*', effect: 'deny', extra: 1 }]
    ]) expect(() => translateExternalConfig(minimalExternal({ policies: bad }))).toThrow(/blocked_configuration/);
    for (const key of ['permissions', 'temperature', 'disable']) {
      if (key === 'disable') {
        expect(() => translateExternalConfig(minimalExternal({ agents: { coordinator: { disable: 'yes' } } }))).toThrow(/blocked_configuration/);
      } else {
        expect(() => translateExternalConfig(minimalExternal({ agents: { coordinator: { [key]: true } } })), key).toThrow(/blocked_configuration/);
      }
    }
    const product = readProductConfig();
    for (const entry of [
      { request: { headers: { authorization: 'x' } } },
      { permissions: [{ action: '*', resource: '*', effect: 'allow' }] },
      { temperature: 0.2 },
      { disabled: true },
      { system: 'x' }
    ]) {
      const config = minimalExternal({ agents: { 'domain-solver': entry } });
      expect(() => {
        const translated = translateExternalConfig(config);
        mergeAgentOptions(translated.v2.agents, { 'domain-solver': product.agents['domain-solver'] }, new Set(['domain-solver']), {
          config, effectiveAllowedModels: translated.effectiveAllowedModels
        });
      }, JSON.stringify(entry)).toThrow(/blocked_configuration/);
    }
    expect(EXTERNAL_TOP_LEVEL_KEYS).not.toContain('plugins');
    expect(RESERVED_KEYS.has('__proto__')).toBe(true);
  });

  it('refuses {file: after JSON unicode unescaping and requires env references for credentials', async () => {
    const unicodeEscaped = JSON.parse('{"model":"p/m","providers":{"p":{"package":"@ai-sdk/openai-compatible","settings":{"baseURL":"\\u007bfile:/etc/passwd}"}}}}');
    expect(() => scanExternalDocument(unicodeEscaped)).toThrow(/not file substitution/);
    const keyFile = JSON.parse('{"model":"p/m","\\u007bfile:/etc/passwd}":1}');
    expect(() => scanExternalDocument(keyFile)).toThrow(/not file substitution/);
    for (const key of ['apiKey', 'api_key', 'token', 'access_token', 'password', 'secret', 'authorization', 'x-api-key']) {
      expect(() => scanExternalDocument({ settings: { [key]: 'plaintext' } }), key).toThrow(/env reference/);
      expect(() => scanExternalDocument({ settings: { [key]: '{env:V15_TEST_KEY}' } }), key).not.toThrow();
    }
    expect(() => scanExternalDocument({ headers: { Authorization: 'Bearer x' } })).toThrow(/env reference/);
    expect(() => scanExternalDocument({ headers: { authorization: 'Bearer x' } })).toThrow(/env reference/);
    expect(() => scanExternalDocument({ headers: { 'x-custom': 'Bearer x' } })).not.toThrow();
    expect(() => scanExternalDocument({ body: { password: 'x' } })).toThrow(/env reference/);
    expect(() => scanExternalDocument({ request: { body: { secret: 'x' } } })).toThrow(/env reference/);
    expect(scanExternalDocument({ settings: { apiKey: '{env:A}', baseURL: '{env:B}' } })).toEqual({ envNames: ['A', 'B'] });
    const dir = tempDir('v15-config-');
    const path = join(dir, 'opencode.json');
    const raw = JSON.stringify(minimalExternal({ providers: { p: { package: '@ai-sdk/openai-compatible', settings: { apiKey: '{env:V15_MISSING_KEY}' }, models: { m: {} } } } }));
    writeFileSync(path, raw);
    delete process.env.V15_MISSING_KEY;
    await expect(loadOpenCodeConfig(path)).rejects.toThrow('blocked_external_input: V15_MISSING_KEY is missing');
    await withEnv({ V15_TEST_KEY: 'synthetic-value-123' }, async () => {
      await expect(loadOpenCodeConfig(path)).rejects.toThrow('V15_MISSING_KEY is missing');
    });
    writeFileSync(path, raw.replace('V15_MISSING_KEY', 'V15_TEST_KEY'));
    await withEnv({ V15_TEST_KEY: 'synthetic-value-123' }, async () => {
      const loaded = await loadOpenCodeConfig(path);
      expect(loaded.environment).toEqual({ V15_TEST_KEY: 'synthetic-value-123' });
      expect(loaded.secrets).toEqual(['synthetic-value-123']);
    });
  });

  it('configDigest is stable across runId/port/token/skills path and changes with effective config', () => {
    const make = (over: Record<string, unknown> = {}) => ({
      model: 'p/m',
      providers: { p: { package: '@ai-sdk/openai-compatible', settings: { apiKey: '{env:K}' }, models: { m: { name: 'M' } } } },
      policies: [{ action: 'skill.use', resource: '*', effect: 'deny' }],
      agents: { coordinator: { description: 'c' } },
      skills: ['/tmp/run-a/opencode/config/opencode/skills'],
      plugins: [{ package: '/repo/apps/opencode-plugin', options: { controlUrl: 'http://127.0.0.1:1111/control', controlToken: 'a'.repeat(40) } }],
      ...over
    });
    const a = make();
    const b = make({
      skills: ['/tmp/run-b/opencode/config/opencode/skills'],
      plugins: [{ package: '/repo/apps/opencode-plugin', options: { controlUrl: 'http://127.0.0.1:2222/control', controlToken: 'b'.repeat(40) } }]
    });
    expect(configDigest(a)).toBe(configDigest(b));
    expect(configDigest(make({ model: 'p/m2' }))).not.toBe(configDigest(a));
    expect(configDigest(make({ agents: { coordinator: { description: 'changed' } } }))).not.toBe(configDigest(a));
    expect(configDigest(make({ providers: { p: { package: '@ai-sdk/openai-compatible', settings: { apiKey: '{env:K}' }, models: { m: { name: 'M2' } } } } }))).not.toBe(configDigest(a));
    expect(configDigest({ ...make(), plugin: [{ package: 'legacy' }] })).toBe(configDigest(a));
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 3. Client pagination
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 3: pagination safety contract', () => {
  it('paginates all pages preserving order and server cursors, and accepts cursor {} or null next as the last page', async () => {
    const seen: Array<string | undefined> = [];
    const pages: Record<string, unknown> = {
      undefined: { data: [1, 2], cursor: { next: 'p2' } },
      p2: { data: [3], cursor: { next: 'p3', previous: null } },
      p3: { data: [4], cursor: {} }
    };
    const items = await paginateAll<number>(async (cursor, signal) => { seen.push(cursor); expect(signal).toBeUndefined(); return pages[String(cursor)]; });
    expect(items).toEqual([1, 2, 3, 4]);
    expect(seen).toEqual([undefined, 'p2', 'p3']);
    await expect(paginateAll(async () => ({ data: [], cursor: { next: null } }))).resolves.toEqual([]);
    await expect(paginateAll(async () => ({ data: ['a'], cursor: { next: undefined } }))).resolves.toEqual(['a']);
    // Duplicate items across pages are preserved, never merged by id.
    await expect(paginateAll(async cursor => cursor ? { data: [{ id: 1 }], cursor: {} } : { data: [{ id: 1 }], cursor: { next: 'x' } })).resolves.toEqual([{ id: 1 }, { id: 1 }]);
  });

  it.each([
    ['missing cursor', { data: [] }],
    ['null cursor', { data: [], cursor: null }],
    ['array cursor', { data: [], cursor: [] }],
    ['scalar cursor', { data: [], cursor: 'x' }],
    ['number cursor', { data: [], cursor: 1 }],
    ['non-array data', { data: {}, cursor: {} }],
    ['null response', null]
  ])('rejects %s instead of treating it as the last page', async (_name, response) => {
    await expect(paginateAll(async () => response)).rejects.toBeInstanceOf(PaginationError);
  });

  it.each([
    ['empty next', { data: [], cursor: { next: '' } }],
    ['number next', { data: [], cursor: { next: 1 } }],
    ['object next', { data: [], cursor: { next: {} } }],
    ['array next', { data: [], cursor: { next: [] } }],
    ['boolean next', { data: [], cursor: { next: true } }]
  ])('rejects %s', async (_name, response) => {
    await expect(paginateAll(async () => response)).rejects.toThrow(/cursor.next/);
  });

  it('rejects repeated cursors and more than maxPages without returning partial data', async () => {
    let calls = 0;
    await expect(paginateAll(async () => { calls++; return { data: [calls], cursor: { next: 'same' } }; })).rejects.toThrow(/repeated/);
    expect(calls).toBe(2);
    let page = 0;
    await expect(paginateAll(async () => { page++; return { data: [page], cursor: { next: `p${page + 1}` } }; }, { maxPages: 3 })).rejects.toThrow(/more than 3 pages/);
    expect(page).toBe(3);
    let defaultPages = 0;
    await expect(paginateAll(async () => { defaultPages++; return { data: [defaultPages], cursor: { next: `p${defaultPages + 1}` } }; })).rejects.toThrow(/more than 100 pages/);
    expect(defaultPages).toBe(100);
    await expect(paginateAll(async () => ({ data: [], cursor: {} }), { maxPages: 0 })).rejects.toThrow(/maxPages/);
  });

  it('forwards the AbortSignal and rejects pre-aborted or mid-pagination aborts', async () => {
    const pre = new AbortController(); pre.abort();
    await expect(paginateAll(async () => ({ data: [], cursor: {} }), { signal: pre.signal })).rejects.toThrow();
    const controller = new AbortController();
    let calls = 0;
    await expect(paginateAll(async (_cursor, signal) => {
      calls++;
      expect(signal).toBe(controller.signal);
      if (calls === 1) { controller.abort(); return { data: [1], cursor: { next: 'p2' } }; }
      return { data: [2], cursor: {} };
    }, { signal: controller.signal })).rejects.toThrow();
    expect(calls).toBe(1);
    const during = new AbortController();
    await expect(paginateAll(async () => { during.abort(); return { data: [], cursor: {} }; }, { signal: during.signal })).rejects.toThrow();
  });

  it('children and messages follow session.list/message.list pages without dropping items', async () => {
    const fake = rawClient({
      'session.list': (_input: any) => ({ data: [], cursor: {} }),
      'message.list': () => ({ data: [], cursor: {} })
    });
    let listPage = 0;
    fake.raw.session.list = vi.fn(async (input: any) => {
      listPage++;
      return listPage === 1 ? { data: [{ id: 'c1' }], cursor: { next: 'c2' } } : { data: [{ id: 'c2' }], cursor: {} };
    }) as never;
    const client = wrapV2Client(fake.raw, '/dir');
    const children = await client.session.children({ sessionID: 'root' });
    expect(children.data.map(c => c.id)).toEqual(['c1', 'c2']);
    expect((fake.raw.session.list as any).mock.calls[0][0]).toMatchObject({ parentID: 'root', limit: 100 });
    expect((fake.raw.session.list as any).mock.calls[0][0]).not.toHaveProperty('cursor');
    expect((fake.raw.session.list as any).mock.calls[1][0]).toMatchObject({ parentID: 'root', limit: 100, cursor: 'c2' });

    let msgPage = 0;
    const messageCalls: any[] = [];
    fake.raw.message.list = vi.fn(async (input: any) => {
      messageCalls.push(input); msgPage++;
      return msgPage === 1
        ? { data: [user('u1', 'hi', 1)], cursor: { next: 'm2' } }
        : { data: [assistant('a1', { parentID: 'u1', time: { created: 2, completed: 3 } })], cursor: {} };
    }) as never;
    const messages = await client.session.messages({ sessionID: 's1' });
    expect(messageCalls[0]).toMatchObject({ sessionID: 's1', limit: 100, order: 'asc' });
    expect(messageCalls[1]).toMatchObject({ sessionID: 's1', limit: 100, cursor: 'm2' });
    expect(messages.data.map(m => m.info.id)).toEqual(['u1', 'a1']);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 4. Session & messages
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 4: session routing, serialization, status and message normalization', () => {
  it('routes prompt vs synthetic with fixed idempotent ids and rejects malformed parts/message ids', async () => {
    const fake = rawClient({ 'session.create': () => ({ id: 's1', agent: 'coordinator' }) });
    const client = wrapV2Client(fake.raw, '/dir');
    await client.session.create({ title: 'T', agent: 'coordinator' });
    expect(fake.calls('session.create')[0]![0]).toEqual({ title: 'T', agent: 'coordinator', location: { directory: '/dir' } });
    const p = await client.session.promptAsync({ sessionID: 's1', agent: 'coordinator', messageID: 'msg_fixed', parts: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] });
    expect(p).toEqual({ data: { id: 'msg_fixed' } });
    expect(fake.calls('session.prompt')[0]![0]).toEqual({ sessionID: 's1', id: 'msg_fixed', text: 'a\nb', delivery: 'steer' });
    expect(fake.calls('session.switchAgent')).toHaveLength(0);
    await client.session.promptAsync({ sessionID: 's1', agent: 'coordinator', messageID: 'msg_fixed', parts: [{ type: 'text', text: 'a' }] });
    expect(fake.calls('session.prompt')[1]![0]).toMatchObject({ id: 'msg_fixed' });
    const s = await client.session.promptAsync({ sessionID: 's1', parts: [{ type: 'text', text: 'notice', synthetic: true }] });
    expect(s.data.id).toMatch(/^msg_/);
    expect(fake.calls('session.synthetic')[0]![0]).toMatchObject({ sessionID: 's1', id: s.data.id, text: 'notice', delivery: 'steer' });
    expect(fake.calls('session.prompt')).toHaveLength(2);
    const generated1 = (await client.session.promptAsync({ sessionID: 's1', parts: [{ type: 'text', text: 'x' }] })).data.id;
    const generated2 = (await client.session.promptAsync({ sessionID: 's1', parts: [{ type: 'text', text: 'x' }] })).data.id;
    expect(generated1).toMatch(/^msg_/); expect(generated2).toMatch(/^msg_/); expect(generated1).not.toBe(generated2);
    await expect(client.session.promptAsync({ sessionID: 's1', parts: [] })).rejects.toThrow(/parts must be text/);
    await expect(client.session.promptAsync({ sessionID: 's1', parts: [{ type: 'text', text: 'a', synthetic: true }, { type: 'text', text: 'b' }] })).rejects.toThrow(/mixed synthetic/);
    await expect(client.session.promptAsync({ sessionID: 's1', messageID: 'bad-id', parts: [{ type: 'text', text: 'a' }] })).rejects.toThrow(/must start with msg_/);
  });

  it('retains the same id when a transport result is unknown and the caller retries with the same messageID', async () => {
    let attempts = 0;
    const fake = rawClient({ 'session.prompt': () => { attempts++; if (attempts === 1) throw new Error('lost response'); return {}; } });
    const client = wrapV2Client(fake.raw, '/dir');
    await expect(client.session.promptAsync({ sessionID: 's1', messageID: 'msg_retry', parts: [{ type: 'text', text: 'go' }] })).rejects.toThrow('lost response');
    await expect(client.session.promptAsync({ sessionID: 's1', messageID: 'msg_retry', parts: [{ type: 'text', text: 'go' }] })).resolves.toEqual({ data: { id: 'msg_retry' } });
    expect(fake.calls('session.prompt').map(c => c[0].id)).toEqual(['msg_retry', 'msg_retry']);
  });

  it('switches agents per session in a serialized queue and aborts the enqueue when switching fails', async () => {
    const order: string[] = [];
    const gate = deferred();
    let switchAttempts = 0;
    let refuseVerifier = true;
    const fake = rawClient({
      'session.switchAgent': async (input: any) => {
        switchAttempts++;
        order.push(`switch-start:${input.agent}`);
        if (switchAttempts === 1) await gate.promise;
        if (input.agent === 'verifier' && refuseVerifier) throw new Error('switch refused');
        order.push(`switch-end:${input.agent}`);
        return {};
      },
      'session.prompt': async (input: any) => { order.push(`prompt:${input.id}`); return {}; }
    });
    const client = wrapV2Client(fake.raw, '/dir');
    const first = client.session.promptAsync({ sessionID: 's1', agent: 'coordinator', messageID: 'msg_1', parts: [{ type: 'text', text: '1' }] });
    const second = client.session.promptAsync({ sessionID: 's1', agent: 'domain-solver', messageID: 'msg_2', parts: [{ type: 'text', text: '2' }] });
    await settle();
    expect(order).toEqual(['switch-start:coordinator']);
    gate.resolve();
    await first; await second;
    expect(order).toEqual(['switch-start:coordinator', 'switch-end:coordinator', 'prompt:msg_1', 'switch-start:domain-solver', 'switch-end:domain-solver', 'prompt:msg_2']);
    await expect(client.session.promptAsync({ sessionID: 's1', agent: 'verifier', messageID: 'msg_3', parts: [{ type: 'text', text: '3' }] })).rejects.toThrow('switch refused');
    expect(order).not.toContain('prompt:msg_3');
    // The failed switch did not update the cached agent: a retry switches again and succeeds.
    refuseVerifier = false;
    const retry = await client.session.promptAsync({ sessionID: 's1', agent: 'verifier', messageID: 'msg_4', parts: [{ type: 'text', text: '4' }] });
    expect(retry.data.id).toBe('msg_4');
    expect(order.at(-1)).toBe('prompt:msg_4');
  });

  it('maps running sessions to busy and marks tracked idle sessions busy while their inbox is non-empty', async () => {
    let running: Record<string, unknown> = {};
    let inbox: Record<string, unknown[]> = {};
    const fake = rawClient({
      'session.active': () => running,
      'session.inbox.list': (input: any) => inbox[input.sessionID] ?? []
    });
    const client = wrapV2Client(fake.raw, '/dir');
    client.track('root');
    await client.session.create({ title: 'T', agent: 'coordinator' });
    inbox = { root: [{ id: 'queued' }] };
    expect((await client.session.status()).data).toEqual({ root: { type: 'busy' }, s1: { type: 'idle' } });
    inbox = {};
    running = { s1: { type: 'running' } };
    expect((await client.session.status()).data).toEqual({ root: { type: 'idle' }, s1: { type: 'busy' } });
    running = { s1: { type: 'weird' } };
    await expect(client.session.status()).rejects.toThrow(/unknown session state/);
  });

  it('normalizes user/synthetic/assistant/tool parts and errors without leaking response bodies', () => {
    const raw = [
      user('u1', 'hello', 1),
      synthetic('s1', 'notice', 2),
      assistant('a1', { parentID: undefined, time: { created: 3, completed: 4 }, tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 0, write: 0 } },
        error: { type: 'provider', status: 503, message: 'upstream failed', response: { body: 'SECRET' } },
        content: [
          { type: 'text', text: 'hi' }, { type: 'reasoning', text: 'think' },
          { type: 'tool', id: 't1', name: 'workspace.read', executed: true, state: { status: 'streaming', input: { path: 'a' }, metadata: { m: 1 }, error: { type: 'aborted', message: 'stop' } } },
          { type: 'tool', id: 't2', name: 'workspace.write', executed: false, state: { status: 'completed', input: { path: 'b' }, content: [{ type: 'text', text: 'out1' }, { type: 'text', text: 'out2' }, { type: 'file', uri: 'data:x' }] } },
          { type: 'tool', id: 't3', name: 'job.run', state: { status: 'error', error: { message: 'boom' } } },
          { type: 'tool', id: 't4', name: 'job.run', state: { status: 'error' } }
        ] })
    ];
    const normalized = normalizeV2Messages('sess', raw);
    expect(normalized[0]).toMatchObject({ info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: 'hello' }] });
    expect(normalized[1]).toMatchObject({ info: { id: 's1', role: 'user' }, parts: [{ type: 'text', synthetic: true, text: 'notice' }] });
    const a = normalized[2]!;
    expect(a.info.parentID).toBe('s1');
    expect(a.info.error).toEqual({ name: 'APIError', data: { message: 'upstream failed', statusCode: 503, type: 'provider' } });
    expect(JSON.stringify(a)).not.toContain('SECRET');
    expect(a.parts[0]).toEqual({ type: 'text', text: 'hi' });
    expect(a.parts[1]).toEqual({ type: 'reasoning', text: 'think' });
    expect(a.parts[2]).toMatchObject({ type: 'tool', id: 't1', callID: 't1', tool: 'workspace.read', metadata: { providerExecuted: true },
      state: { status: 'pending', input: { path: 'a' }, metadata: { m: 1, interrupted: true } } });
    expect(a.parts[2]).not.toHaveProperty('state.output');
    expect(a.parts[3]).toMatchObject({ metadata: { providerExecuted: false }, state: { status: 'completed', output: 'out1\nout2' } });
    expect(a.parts[4]).toMatchObject({ metadata: { providerExecuted: 'unknown' }, state: { status: 'error', error: 'boom' } });
    expect(a.parts[5]).toMatchObject({ state: { status: 'error', error: 'tool error' } });
    expect(extractTextContent([{ type: 'text', text: 'x' }, { type: 'file', uri: 'data:x' }, { type: 'text', text: 'y' }])).toBe('x\ny');
    expect(normalizeV2Error(undefined)).toBeUndefined();
    expect(normalizeV2Error({ type: 'aborted', status: 999 })).toEqual({ name: 'MessageAbortedError', data: { type: 'aborted' } });
    expect(normalizeV2Error({ type: 'auth_error' })).toMatchObject({ name: 'ProviderAuthError' });
    expect(normalizeV2Error({ type: 'context_overflow' })).toMatchObject({ name: 'ContextOverflowError' });
    expect(normalizeV2Error({ type: 'content_filter' })).toMatchObject({ name: 'ContentFilterError' });
    expect(normalizeV2Error({ type: 'max_tokens' })).toMatchObject({ name: 'MessageOutputLengthError' });
    expect(normalizeV2Error({ type: 'mystery' })).toEqual({ name: 'UnknownError', data: { type: 'mystery' } });
    expect(normalizeV2Error('oops')).toEqual({ name: 'UnknownError', data: {} });
  });

  it('binds parentID to the latest strictly increasing trigger and fails closed on ambiguous segments while still emitting the assistant', () => {
    const parentOf = (raw: unknown[]) => normalizeV2Messages('s', raw).find(m => m.info.role === 'assistant')!.info.parentID;
    // synthetic1, synthetic2 strictly increasing -> latest synthetic wins.
    expect(parentOf([synthetic('s1', 'n1', 10), synthetic('s2', 'n2', 20), assistant('a1', { time: { created: 30 } })])).toBe('s2');
    // user1, synthetic2 strictly increasing -> synthetic2 wins (one user only).
    expect(parentOf([user('u1', 'go', 10), synthetic('s2', 'n2', 20), assistant('a1', { time: { created: 30 } })])).toBe('s2');
    // Two user triggers are ambiguous -> parentID undefined, assistant still emitted with its own id/time.
    const twoUsers = normalizeV2Messages('s', [user('u1', 'a', 10), user('u2', 'b', 20), assistant('a1', { time: { created: 30 } })]);
    expect(twoUsers.find(m => m.info.role === 'assistant')).toMatchObject({ info: { id: 'a1', parentID: undefined, time: { created: 30 } } });
    // Timestamp tie, missing time, duplicate trigger id, empty trigger id -> all fail closed.
    expect(parentOf([synthetic('s1', 'a', 10), synthetic('s2', 'b', 10), assistant('a1')])).toBeUndefined();
    expect(parentOf([synthetic('s1', 'a', 10), { id: 's2', type: 'synthetic', text: 'b' }, assistant('a1')])).toBeUndefined();
    expect(parentOf([user('dup', 'a', 10), synthetic('dup', 'b', 20), assistant('a1')])).toBeUndefined();
    expect(parentOf([user('', 'a', 10), assistant('a1')])).toBeUndefined();
    expect(parentOf([assistant('a1')])).toBeUndefined();
    // A new idle segment resets the pending trigger; an unassociated assistant in the new segment is still emitted.
    const segments = normalizeV2Messages('s', [user('u1', 'a', 1), assistant('a1', { time: { created: 2, completed: 3 } }), { id: 'i1', type: 'idle', outcome: 'completed', time: { created: 4 } }, assistant('a2', { time: { created: 5, completed: 6 } })]);
    expect(segments.filter(m => m.info.role === 'assistant').map(m => m.info.parentID)).toEqual(['u1', undefined]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 5. Abort
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 5: abort semantics', () => {
  it('returns true for interrupted:true and for interrupted:false only when idle with empty inbox', async () => {
    let interruptReply: unknown = { interrupted: true };
    let activeMap: Record<string, unknown> = {};
    let inboxItems: unknown[] = [];
    const fake = rawClient({
      'session.interrupt': () => interruptReply,
      'session.active': () => activeMap,
      'session.inbox.list': () => inboxItems
    });
    const client = wrapV2Client(fake.raw, '/dir');
    expect(await client.session.abort({ sessionID: 's1' })).toEqual({ data: true });
    interruptReply = { interrupted: false };
    activeMap = {}; inboxItems = [];
    expect(await client.session.abort({ sessionID: 's1' })).toEqual({ data: true });
    activeMap = { s1: { type: 'running' } };
    expect(await client.session.abort({ sessionID: 's1' })).toEqual({ data: false });
    activeMap = {}; inboxItems = [{ id: 'queued' }];
    expect(await client.session.abort({ sessionID: 's1' })).toEqual({ data: false });
  });

  it.each([
    ['null', null], ['empty object', {}], ['string flag', { interrupted: 'yes' }], ['array', []], ['number', 1]
  ])('rejects malformed interrupt reply %s', async (_name, reply) => {
    const fake = rawClient({ 'session.interrupt': () => reply });
    const client = wrapV2Client(fake.raw, '/dir');
    await expect(client.session.abort({ sessionID: 's1' })).rejects.toThrow(/opencode_interrupt: malformed reply/);
  });

  it('forwards AbortSignal to interrupt/active/inbox and propagates timeout/abort errors', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const fake = rawClient({
      'session.interrupt': async (_input: any, opts: any) => { signals.push(opts?.signal); return { interrupted: false }; },
      'session.active': async (opts: any) => { signals.push(opts?.signal); return {}; },
      'session.inbox.list': async (_input: any, opts: any) => { signals.push(opts?.signal); return []; }
    });
    const client = wrapV2Client(fake.raw, '/dir');
    const controller = new AbortController();
    expect(await client.session.abort({ sessionID: 's1' }, { signal: controller.signal })).toEqual({ data: true });
    expect(signals).toHaveLength(3);
    expect(signals.every(s => s === controller.signal)).toBe(true);
    const timeout = rawClient({ 'session.interrupt': async (_input: any, opts: any) => { opts?.signal?.throwIfAborted(); return { interrupted: true }; } });
    const timedOut = wrapV2Client(timeout.raw, '/dir');
    const aborted = new AbortController(); aborted.abort();
    await expect(timedOut.session.abort({ sessionID: 's1' }, { signal: aborted.signal })).rejects.toThrow();
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 6. Tool binding
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 6: composite trusted-call binding', () => {
  it('isolates the same callID across sessions by the composite session/message/call key', async () => {
    const control = mockControl(call => call.operation === 'tool.execute' ? { echo: call.sessionID } : {});
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } });
      await h.toolBefore({ sessionID: 'B', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } });
      expect(h.controller.inspect.pendingCalls.size).toBe(2);
      const a = await h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', messageID: 'm1', callID: 'c1' });
      expect(a.output).toContain('"echo":"A"');
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', messageID: 'm1', callID: 'c1' })).rejects.toThrow('missing trusted call');
      const b = await h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'B', messageID: 'm1', callID: 'c1' });
      expect(b.output).toContain('"echo":"B"');
      // Different messageID is a different composite key.
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm2', input: { path: 'materials/a' } });
      expect(h.controller.inspect.pendingCalls.size).toBe(1);
    } finally { control.restore(); h.dispose(); }
  });

  it('refuses concurrent duplicate registration of one key', async () => {
    const gate = deferred();
    const control = mockControl(async call => { if (call.operation === 'tool.before') await gate.promise; return {}; });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      const first = h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } });
      await settle(1);
      await expect(h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } })).rejects.toThrow('denied: duplicate call');
      gate.resolve();
      await first;
      await expect(h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', messageID: 'm1', input: { path: 'materials/a' } })).rejects.toThrow('denied: duplicate call');
    } finally { control.restore(); h.dispose(); }
  });

  it('cleans pending calls on session deletion, execution failure/interruption and an epoch change during approval', async () => {
    const gate = deferred();
    let deferBefore = false;
    const control = mockControl(async call => { if (call.operation === 'tool.before' && deferBefore) await gate.promise; return {}; });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', input: { path: 'materials/a' } });
      await h.event('session.execution.interrupted', { sessionID: 'A', reason: 'user' });
      expect(h.controller.inspect.pendingCalls.has('A\0msg-1\0c1')).toBe(false);
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', callID: 'c1' })).rejects.toThrow('missing trusted call');
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c2', input: { path: 'materials/a' } });
      await h.event('session.execution.failed', { sessionID: 'A', error: { type: 'provider' } });
      expect(h.controller.inspect.pendingCalls.has('A\0msg-1\0c2')).toBe(false);
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c3', input: { path: 'materials/a' } });
      await h.event('session.deleted', { sessionID: 'A' });
      expect(h.controller.inspect.pendingCalls.size).toBe(0);
      deferBefore = true;
      const pending = h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c4', input: { path: 'materials/a' } });
      await settle(1);
      await h.event('session.deleted', { sessionID: 'A' });
      gate.resolve();
      await expect(pending).rejects.toThrow('denied: session stopped');
      expect(h.controller.inspect.pendingCalls.size).toBe(0);
    } finally { control.restore(); h.dispose(); }
  });

  it('consumes a trusted call synchronously once, verifies the decoded argument digest and rejects invalid arguments before RPC', async () => {
    const gate = deferred();
    const control = mockControl(async call => { if (call.operation === 'tool.execute') await gate.promise; return { ok: true }; });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      await expect(h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'bad', input: { path: 123 } })).rejects.toThrow('denied: argument');
      expect(control.calls).toHaveLength(0);
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c1', input: { path: 'materials/a', cursor: 'x' } });
      const first = h.executeTool('workspace.read', { cursor: 'x', path: 'materials/a' }, { sessionID: 'A', callID: 'c1' });
      const second = h.executeTool('workspace.read', { path: 'materials/a', cursor: 'x' }, { sessionID: 'A', callID: 'c1' });
      await expect(second).rejects.toThrow('missing trusted call');
      gate.resolve();
      await first;
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'c2', input: { path: 'materials/a' } });
      await expect(h.executeTool('workspace.read', { path: 'materials/b' }, { sessionID: 'A', callID: 'c2' })).rejects.toThrow('missing trusted call');
      expect(control.ops('tool.execute')).toHaveLength(1);
    } finally { control.restore(); h.dispose(); }
  });

  it('forwards toolCtx.signal and toolCtx.id, validates rpcTimeoutMs and prunes expired calls', async () => {
    let capturedSignal: AbortSignal | undefined;
    const bodies: any[] = [];
    let approvalTimeout: unknown;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const result = body.operation === 'tool.before' ? (approvalTimeout !== undefined ? { rpcTimeoutMs: approvalTimeout } : {}) : { ok: true };
      return new Response(JSON.stringify({ result }), { status: 200 });
    });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      const controller = new AbortController();
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'ctx-call', messageID: 'm1', input: { path: 'materials/a' } });
      await h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', messageID: 'm1', callID: 'ctx-call', signal: controller.signal });
      const execBody = bodies.find(b => b.operation === 'tool.execute');
      expect(execBody).toMatchObject({ sessionID: 'A', input: { tool: 'workspace.read', callID: 'ctx-call', messageID: 'm1', args: { path: 'materials/a' } } });
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);
      controller.abort();
      expect(capturedSignal!.aborted).toBe(true);
      for (const bad of [0, -1, 1.5, 609001, '1000', null]) {
        approvalTimeout = bad;
        const before = bodies.length;
        await expect(h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: `t-${String(bad)}`, input: { path: 'materials/a' } })).rejects.toThrow(/denied: control reply/);
        expect(bodies.length).toBe(before + 1); // tool.before RPC happened, no pending call registered
      }
      approvalTimeout = undefined;
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'old', input: { path: 'materials/a' } });
      expect(h.controller.inspect.pendingCalls.has('A\0msg-1\0old')).toBe(true);
      now += 15 * 60_000 + 1;
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'new', input: { path: 'materials/a' } });
      expect(h.controller.inspect.pendingCalls.has('A\0msg-1\0old')).toBe(false);
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', callID: 'old' })).rejects.toThrow('missing trusted call');
    } finally { spy.mockRestore(); h.dispose(); }
  });

  it('times out a hung tool execution through the approved rpcTimeoutMs', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.operation === 'tool.before') return Promise.resolve(new Response(JSON.stringify({ result: { rpcTimeoutMs: 30 } }), { status: 200 }));
      return new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const h = createPluginHarness({ tools: ['workspace.read'] });
    try {
      await h.toolBefore({ sessionID: 'A', tool: 'workspace.read', callID: 'slow', input: { path: 'materials/a' } });
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'A', callID: 'slow' })).rejects.toThrow('denied: control unavailable');
    } finally { spy.mockRestore(); h.dispose(); }
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 7. Strict schema
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 7: 33 tool schemas, descriptions and strict fail-closed validation', () => {
  const ALL_TOOLS = [
    'artifact.publish', 'artifact.read', 'callback.close', 'callback.create', 'callback.poll', 'challenge.assign', 'challenge.list',
    'challenge.read', 'challenge.unassign', 'completion.request', 'experience.read', 'experience.search', 'http.batch', 'http.request',
    'job.cancel', 'job.read', 'job.run', 'package.prepare', 'package.publish', 'package.read', 'progress.note', 'progress.read',
    'recon.note', 'recon.read', 'task.stop', 'verification.read', 'verification.report', 'workspace.diff', 'workspace.list',
    'workspace.read', 'workspace.search', 'workspace.view', 'workspace.write'
  ];
  const DESCRIBED = [
    'recon.note', 'recon.read', 'experience.search', 'experience.read', 'progress.read', 'progress.note', 'completion.request',
    'verification.report', 'verification.read', 'package.prepare', 'challenge.assign', 'package.publish', 'package.read',
    'artifact.publish', 'artifact.read', 'workspace.list', 'workspace.read', 'workspace.view', 'workspace.search', 'workspace.diff',
    'workspace.write', 'job.run', 'http.request', 'http.batch', 'callback.create', 'callback.poll', 'callback.close',
    'challenge.list', 'challenge.read'
  ];
  const plugin = createPluginHarness({ tools: [...ALL_TOOLS] });
  const bytes = (name: string) => Buffer.byteLength(plugin.description(name), 'utf8');

  it('registers the exact 33 managed tools and keeps the 29 description budgets without raising limits', () => {
    expect([...MANAGED_TOOL_NAMES].sort()).toEqual(ALL_TOOLS);
    expect(MANAGED_TOOL_NAMES).toHaveLength(33);
    expect([...STRICT_TOOLS].sort()).toEqual(['callback.create', 'package.publish', 'verification.report']);
    expect(plugin.toolIds()).toEqual(ALL_TOOLS.map(managedToolId).sort());
    expect(Object.keys(MANAGED_TOOL_DESCRIPTIONS).sort()).toEqual([...DESCRIBED].sort());
    expect(DESCRIBED).toHaveLength(29);
    for (const name of DESCRIBED) {
      expect(plugin.description(name), name).not.toBe('');
      expect(plugin.description(name).startsWith('CTF managed '), name).toBe(false);
    }
    const total = DESCRIBED.reduce((sum, name) => sum + bytes(name), 0);
    expect(total).toBeGreaterThanOrEqual(6_000);
    expect(total).toBeLessThanOrEqual(11_264);
    const product = readProductConfig();
    const active = DESCRIBED.filter(name => agentPermission(product, 'domain-solver', managedToolId(name)) === 'allow');
    expect(active.reduce((sum, name) => sum + bytes(name), 0)).toBeLessThanOrEqual(6_800);
    expect(bytes('challenge.assign')).toBe(608);
    expect(bytes('http.batch')).toBeLessThanOrEqual(294);
    for (const name of ALL_TOOLS.filter(name => !DESCRIBED.includes(name))) {
      expect(plugin.description(name).startsWith('CTF managed '), name).toBe(true);
    }
  });

  it('keeps unknown keys through decoding on every strict top-level and nested object', () => {
    const shapes: Array<[string, Array<string | number>, string[]]> = [
      ['callback.create', [], ['http_response', 'http_routes', 'label', 'protocol', 'responses', 'tcp_framing']],
      ['package.publish', [], ['argv', 'candidate', 'extraction', 'files', 'premises']],
      ['verification.report', [], ['comparison', 'evidence', 'issues', 'judgment', 'mode', 'premises', 'rationale', 'requirements', 'sourceFlow']],
      ['recon.note', ['premises', '[]'], ['refs', 'statement', 'status']],
      ['http.request', ['body_pacing'], ['chunk_bytes', 'interval_ms']],
      ['callback.create', ['tcp_framing'], ['close_after_last', 'delimiter_base64', 'frame_bytes', 'mode', 'send_first_on_connect']],
      ['callback.create', ['http_routes', '[]'], ['body_base64', 'content_type', 'path', 'status']],
      ['callback.create', ['http_response'], ['body_base64', 'content_type', 'status']],
      ['package.publish', ['candidate'], ['end', 'ref', 'start']],
      ['package.publish', ['files', '[]', 0], ['kind', 'path', 'purpose', 'ref']],
      ['package.publish', ['files', '[]', 1], ['kind', 'name', 'path', 'purpose']],
      ['verification.report', ['premises', '[]'], ['statement', 'status']],
      ['verification.report', ['requirements'], ['continuousIntegrity', 'declaredDependenciesOnly']],
      ['verification.report', ['evidence', '[]', 0], ['context', 'end', 'job', 'kind', 'necessary', 'start', 'stream']],
      ['verification.report', ['evidence', '[]', 1], ['context', 'end', 'kind', 'necessary', 'ref', 'start']],
      ['verification.report', ['comparison', 0], ['end', 'evidence', 'start']],
      ['verification.report', ['comparison', 1], ['evidence', 'match']]
    ];
    for (const [tool, path, keys] of shapes) {
      const shape = nestedShape(tool, path);
      expect(shape.keepsUnknown, `${tool} ${path.join('.')}`).toBe(true);
      expect(shape.keys, `${tool} ${path.join('.')}`).toEqual([...keys].sort());
    }
    expect(nestedShape('http.request', ['body_pacing'])).toMatchObject({ required: ['chunk_bytes', 'interval_ms'] });
    expect(nestedShape('recon.note', ['premises', '[]'])).toMatchObject({ required: ['refs', 'statement', 'status'] });
    expect(nestedShape('package.publish', ['candidate'])).toMatchObject({ required: ['ref'] });
    expect(nestedShape('verification.report', ['requirements'])).toMatchObject({ required: ['continuousIntegrity', 'declaredDependenciesOnly'] });
  });

  it('rejects unknown keys at both decode and execute.before with zero RPC/reservation', async () => {
    const validReport = { judgment: 'verified', mode: 'reproduce', rationale: 'r', sourceFlow: 's' };
    const validPackage = { candidate: { ref: 'r' }, extraction: 'x' };
    const cases: Array<[string, unknown]> = [
      ['callback.create', { extra: 1 }],
      ['package.publish', { ...validPackage, extra: 1 }],
      ['package.publish', { candidate: { ref: 'r', extra: 1 }, extraction: 'x' }],
      ['package.publish', { ...validPackage, files: [{ kind: 'artifact', ref: 'r', path: 'p', purpose: 'script', extra: 1 }] }],
      ['verification.report', { ...validReport, extra: 1 }],
      ['verification.report', { ...validReport, premises: [{ statement: 'x', status: 'tested', extra: 1 }] }],
      ['verification.report', { ...validReport, requirements: { continuousIntegrity: true, declaredDependenciesOnly: true, extra: 1 } }],
      ['verification.report', { ...validReport, evidence: [{ kind: 'job', job: 'j', stream: 'stdout', necessary: true, context: 'c', extra: 1 }] }],
      ['verification.report', { ...validReport, comparison: { evidence: 0, start: 0, end: 1, extra: 1 } }],
      ['verification.report', { ...validReport, comparison: { evidence: 0, match: 'exact', extra: 1 } }],
      ['recon.note', { slot: 'facts', premises: [{ statement: 'x', status: 'tested', refs: ['r'], extra: 1 }] }],
      ['http.request', { url: 'http://127.0.0.1/', body_pacing: { chunk_bytes: 1, interval_ms: 100, extra: 1 } }],
      ['callback.create', { tcp_framing: { mode: 'chunk', extra: 1 } }],
      ['callback.create', { http_routes: [{ path: '/x', body_base64: '', extra: 1 }] }],
      ['callback.create', { http_response: { status: 200, extra: 1 } }]
    ];
    const control = mockControl();
    const h = createPluginHarness({ tools: [...ALL_TOOLS] });
    try {
      for (const [tool, bad] of cases) {
        expect(() => decodeArgs(tool, bad), `${tool} decode`).toThrow();
        expect(acceptsArgs(tool, bad), `${tool} accepts`).toBe(false);
        const before = control.calls.length;
        await expect(h.toolBefore({ sessionID: 'A', tool, callID: `bad-${tool}`, input: bad }), `${tool} before`).rejects.toThrow('denied: argument');
        expect(control.calls.length, `${tool} RPC`).toBe(before);
        expect(h.controller.inspect.pendingCalls.size).toBe(0);
      }
      // Valid strict objects still decode.
      expect(acceptsArgs('package.publish', validPackage)).toBe(true);
      expect(acceptsArgs('verification.report', validReport)).toBe(true);
      expect(acceptsArgs('callback.create', {})).toBe(true);
      expect(acceptsArgs('verification.report', { ...validReport, requirements: { continuousIntegrity: true, declaredDependenciesOnly: false },
        evidence: [{ kind: 'artifact', ref: 'r', necessary: true, context: 'c' }], comparison: { evidence: 0, match: 'exact' } })).toBe(true);
      expect(acceptsArgs('package.publish', { candidate: { ref: 'r', start: 0, end: 2 }, extraction: 'x', files: [{ kind: 'material', name: 'm', path: 'p', purpose: 'input' }] })).toBe(true);
    } finally { control.restore(); h.dispose(); }
  });

  it('enforces integer bounds, regexes, unions, diffPath, list limits and bothOrNeither', () => {
    const ok = (tool: string, args: unknown, expected = true) => expect(acceptsArgs(tool, args), `${tool} ${JSON.stringify(args)}`).toBe(expected);
    // recon.read regex/integer/list bounds
    ok('recon.read', { cursor: '1:2' }); ok('recon.read', { cursor: '0:1' }, false); ok('recon.read', { cursor: '1:' }, false);
    ok('recon.read', { start_sequence: 0 }); ok('recon.read', { start_sequence: -1 }, false); ok('recon.read', { end_sequence: 1 }); ok('recon.read', { end_sequence: 0 }, false);
    ok('recon.read', { limit: 1 }); ok('recon.read', { limit: 40 }); ok('recon.read', { limit: 0 }, false); ok('recon.read', { limit: 41 }, false); ok('recon.read', { limit: 1.5 }, false);
    ok('recon.read', { kind: 'tool' }); ok('recon.read', { kind: 'other' }, false); ok('recon.read', { ids: Array(40).fill(1) }); ok('recon.read', { ids: Array(41).fill(1) }, false); ok('recon.read', { ids: [0] }, false);
    // progress.read / progress.note unions and limits
    ok('progress.read', {}); ok('progress.read', { limit: 200 }); ok('progress.read', { limit: 201 }, false);
    ok('progress.note', { stage: 'recovery', route: 'redirect', summary: 's' }); ok('progress.note', { stage: 'nope', route: 'continue', summary: 's' }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 'x'.repeat(800) }); ok('progress.note', { stage: 'solve', route: 'continue', summary: 'x'.repeat(801) }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', reviewed_ids: Array(32).fill(1) }); ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', reviewed_ids: Array(33).fill(1) }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', required_checks: Array(3).fill('c') }); ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', required_checks: Array(4).fill('c') }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', required_checks: ['x'.repeat(161)] }, false);
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', capabilityGap: { kind: 'harness_contract', detail: 'd' } });
    ok('progress.note', { stage: 'solve', route: 'continue', summary: 's', capabilityGap: { kind: 'bad', detail: 'd' } }, false);
    // recon.note lengths and premises max
    ok('recon.note', { text: 'x'.repeat(300) }); ok('recon.note', { text: 'x'.repeat(301) }, false);
    ok('recon.note', { test: 'x'.repeat(200) }); ok('recon.note', { test: 'x'.repeat(201) }, false);
    const premise = { statement: 'x', status: 'tested', refs: ['r'] };
    ok('recon.note', { premises: Array(4).fill(premise) }); ok('recon.note', { premises: Array(5).fill(premise) }, false);
    ok('recon.note', { premises: [{ ...premise, statement: 'x'.repeat(81) }] }, false);
    // diffPath
    for (const path of ['materials/a', 'work/dir/a', 'published/ref.bin']) { ok('workspace.view', { path }); ok('workspace.diff', { a: path, b: path }); }
    for (const path of ['callbacks/a', 'materials/../a', 'materials/./a', 'materials//a', 'materials/', 'a', '/materials/a', 'materials\\a', 'materials/a\0b']) {
      ok('workspace.view', { path }, false); ok('workspace.diff', { a: path, b: 'work/x' }, false);
    }
    // bothOrNeither
    ok('package.publish', { candidate: { ref: 'r' }, extraction: 'x' });
    ok('package.publish', { candidate: { ref: 'r', start: 0, end: 1 }, extraction: 'x' });
    ok('package.publish', { candidate: { ref: 'r', start: 0 }, extraction: 'x' }, false);
    ok('package.publish', { candidate: { ref: 'r', end: 1 }, extraction: 'x' }, false);
    ok('package.publish', { candidate: { ref: 'r', start: -1, end: 1 }, extraction: 'x' }, false);
    ok('package.publish', { candidate: { ref: 'r', start: 0, end: 1.5 }, extraction: 'x' }, false);
    // callback.create/poll/job/http unions and bounds
    ok('callback.create', { protocol: 'tcp' }); ok('callback.create', { protocol: 'udp' }, false);
    ok('callback.create', { http_routes: [{ path: '/a', body_base64: '' }] }); ok('callback.create', { http_routes: [] }, false); ok('callback.create', { http_routes: Array(9).fill({ path: '/a', body_base64: '' }) }, false);
    ok('callback.create', { http_response: { status: 200, body_base64: '' } }); ok('callback.create', { http_response: { status: 201, body_base64: '' } }, false);
    ok('callback.create', { tcp_framing: { frame_bytes: 1 } }); ok('callback.create', { tcp_framing: { frame_bytes: 0 } }, false); ok('callback.create', { tcp_framing: { frame_bytes: 8193 } }, false);
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    ok('callback.poll', { channel: uuid, cursor: '123', limit: 50, wait_ms: 10000 }); ok('callback.poll', { channel: 'nope' }, false); ok('callback.poll', { channel: uuid, cursor: 'a' }, false);
    ok('callback.poll', { channel: uuid, limit: 51 }, false); ok('callback.poll', { channel: uuid, wait_ms: 10001 }, false);
    ok('job.run', { argv: ['sh', '-c', 'true'] }); ok('job.run', { argv: [] }, false); ok('job.run', { argv: Array(33).fill('a') }, false);
    ok('job.run', { argv: ['a'], timeout_ms: 600000, wait_ms: 30000 }); ok('job.run', { argv: ['a'], timeout_ms: 600001 }, false); ok('job.run', { argv: ['a'], wait_ms: 30001 }, false);
    ok('job.read', { job: uuid, stream: 'stdout' }); ok('job.read', { job: 'bad', stream: 'stdout' }, false); ok('job.read', { job: uuid, stream: 'other' }, false);
    ok('http.request', { url: 'http://127.0.0.1:1/x', method: 'POST', timeout_ms: 60000 }); ok('http.request', { url: 'not a url' }, false); ok('http.request', { url: 'http://127.0.0.1/', method: 'TRACE' }, false);
    ok('http.request', { url: 'http://127.0.0.1/', timeout_ms: 0 }, false); ok('http.request', { url: 'http://127.0.0.1/', timeout_ms: 60001 }, false);
    ok('http.request', { url: 'http://127.0.0.1/', body: 'x'.repeat(65536) }); ok('http.request', { url: 'http://127.0.0.1/', body: 'x'.repeat(65537) }, false);
    ok('http.batch', { requests: [{ url: 'http://127.0.0.1/' }, { url: 'http://127.0.0.1/' }] }); ok('http.batch', { requests: [{ url: 'http://127.0.0.1/' }] }, false);
    ok('http.batch', { requests: Array(9).fill({ url: 'http://127.0.0.1/' }) }, false);
    ok('workspace.write', { path: 'work/a', content: 'x', encoding: 'base64' }); ok('workspace.write', { path: 'work/a', content: 'x', encoding: 'utf16' }, false);
    ok('challenge.assign', { role: 'domain-solver', challenge: 'X' }); ok('challenge.assign', { role: 'coordinator', challenge: 'X' }, false);
    ok('challenge.list', {}); ok('challenge.list', { extra: 1 });
    // strictStruct helper directly
    const strict = strictStruct({ a: Schema.String });
    expect(() => Schema.decodeUnknownSync(strict as any)({ a: 'x', extra: 1 })).toThrow(/Unknown key/);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 8. Synthetic context
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 8: synthetic context acceptance, idempotent replay and compaction', () => {
  const display = { ref: 'r1', role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };
  const notice = backgroundResult({ sessionID: 'child', state: 'completed', description: '[ctf:ref-1]' });

  it('accepts only canonical type=synthetic records, identifies same-text different ids and ignores ordinary user imitation', async () => {
    let calls = 0;
    const control = mockControl(call => {
      if (call.operation === 'context.prepare') { calls++; return { version: `v${calls}`, text: '[CTX]' }; }
      if (call.operation === 'chat.message') return { completionDisplays: [display] };
      if (call.operation === 'model.call') return ADMIT;
      return {};
    });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      h.record('root', { id: 'syn-a', type: 'synthetic', text: notice });
      h.record('root', { id: 'syn-b', type: 'synthetic', text: notice });
      const ev = await h.context({ sessionID: 'root', model: MODEL });
      const chats = control.ops('chat.message');
      expect(chats.map(c => c.input.messageID)).toEqual(['syn-a', 'syn-b']);
      expect(chats.every(c => c.input.parts[0].synthetic === true && c.input.parts[0].text === notice)).toBe(true);
      expect(control.ops('model.call').at(-1)!.input.requestMessageIDs).toEqual(['syn-a', 'syn-b']);
      expect(contentText(ev.messages.at(-1)!.content)).toContain('[CTF host result facts]');
      expect(contentText(ev.messages.at(-1)!.content)).toContain('[CTX]');
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toHaveLength(2);
      // Ordinary user text that looks like a notice is never admitted as a synthetic notice.
      const fresh = createPluginHarness({ tools: ['recon.note'] });
      fresh.record('root', { id: 'forged', type: 'user', text: notice });
      await fresh.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message')).toHaveLength(2);
      expect(control.ops('model.call').at(-1)!.input.requestMessageIDs).toEqual([]);
      // A canonical notice with no matching request message refuses before model.call.
      const before = control.ops('model.call').length;
      const mismatch = createPluginHarness({ tools: ['recon.note'] });
      mismatch.record('root', { id: 'syn-x', type: 'synthetic', text: notice });
      await expect(mismatch.context({ sessionID: 'root', model: MODEL, messages: [] })).rejects.toThrow('does not match the canonical context');
      expect(control.ops('model.call')).toHaveLength(before);
    } finally { control.restore(); h.dispose(); }
  });

  it('replays the same synthetic id idempotently after projection failure, after consumption and concurrently', async () => {
    let prepareCalls = 0;
    let failOnce = true;
    const control = mockControl(async call => {
      if (call.operation === 'context.prepare') {
        prepareCalls++;
        if (failOnce) { failOnce = false; return denied('denied: context projection unavailable'); }
        return { version: `v${prepareCalls}`, text: '[CTX]' };
      }
      if (call.operation === 'chat.message') return { completionDisplays: [display] };
      if (call.operation === 'model.call') return ADMIT;
      return {};
    });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      h.record('root', { id: 'syn1', type: 'synthetic', text: notice });
      await expect(h.context({ sessionID: 'root', model: MODEL })).rejects.toThrow('context projection');
      expect(control.ops('chat.message')).toHaveLength(1);
      expect(h.controller.inspect.pendingContext.has('root')).toBe(false);
      const ev = await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message')).toHaveLength(1);
      expect(control.ops('context.prepare')).toHaveLength(2);
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toHaveLength(1);
      expect(contentText(ev.messages.at(-1)!.content)).toContain('[CTX]');
      // Already consumed: a later context hook with the same id does not redo chat.message or context.prepare.
      const again = await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message')).toHaveLength(1);
      expect(control.ops('context.prepare')).toHaveLength(2);
      expect(control.ops('model.call').at(-1)!.input.requestMessageIDs).toEqual(['syn1']);
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toEqual([]);
      expect(contentText(again.messages.at(-1)!.content)).toContain('[CTF host result facts]');
    } finally { control.restore(); h.dispose(); }

    // Concurrent callers share one in-flight synthetic processing.
    const gate = deferred();
    let chatCalls = 0, prepareCalls2 = 0;
    const control2 = mockControl(async call => {
      if (call.operation === 'chat.message') { chatCalls++; return { completionDisplays: [display] }; }
      if (call.operation === 'context.prepare') { prepareCalls2++; await gate.promise; return { version: 'v1', text: '[CTX]' }; }
      if (call.operation === 'model.call') return ADMIT;
      return {};
    });
    const concurrent = createPluginHarness({ tools: ['recon.note'] });
    try {
      concurrent.record('root', { id: 'syn-c', type: 'synthetic', text: notice });
      const first = concurrent.context({ sessionID: 'root', model: MODEL });
      const second = concurrent.context({ sessionID: 'root', model: MODEL });
      await settle();
      expect(chatCalls).toBe(1);
      expect(prepareCalls2).toBe(1);
      gate.resolve();
      await Promise.all([first, second]);
      expect(chatCalls).toBe(1);
      expect(prepareCalls2).toBe(1);
    } finally { control2.restore(); concurrent.dispose(); }
  });

  it('propagates pendingContext deliveries, retains them on model.call failure and clears them after success', async () => {
    let failModel = true;
    let version = 0;
    const control = mockControl(call => {
      if (call.operation === 'context.prepare') { version++; return { version: `v${version}`, text: `[CTX v${version}]` }; }
      if (call.operation === 'model.call') return failModel ? denied('denied: budget') : ADMIT;
      return {};
    });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      const text = await h.prompt({ sessionID: 'root', messageID: 'u1', text: 'dispatch' });
      expect(text).toContain('[CTX v1]');
      expect(h.controller.inspect.pendingContext.get('root')).toEqual([{ version: 'v1', placement: 'chat.message', messageID: 'u1' }]);
      await expect(h.context({ sessionID: 'root', model: MODEL })).rejects.toThrow('denied');
      expect(h.controller.inspect.pendingContext.get('root')).toHaveLength(1);
      failModel = false;
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toEqual([{ version: 'v1', placement: 'chat.message', messageID: 'u1' }]);
      expect(h.controller.inspect.pendingContext.has('root')).toBe(false);
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call').at(-1)!.input.contextDeliveries).toEqual([]);
      // A projection failure never adds a pending delivery and propagates.
      const failing = mockControl(call => call.operation === 'context.prepare' ? denied('denied: projection failed') : ADMIT);
      const h2 = createPluginHarness({ tools: ['recon.note'] });
      try {
        await expect(h2.prompt({ sessionID: 'root', messageID: 'u2', text: 'x' })).rejects.toThrow('projection failed');
        expect(h2.controller.inspect.pendingContext.has('root')).toBe(false);
      } finally { failing.restore(); h2.dispose(); }
    } finally { control.restore(); h.dispose(); }
  });

  it('clears only visibleContext on compaction while preserving synthetic delivery state', async () => {
    const visibleVersions: Array<string | undefined> = [];
    let version = 0;
    const control = mockControl(call => {
      if (call.operation === 'context.prepare') {
        visibleVersions.push(call.input.visibleVersion);
        version++;
        return { version: `v${version}`, text: `[CTX v${version}]` };
      }
      if (call.operation === 'chat.message') return { completionDisplays: [display] };
      if (call.operation === 'model.call') return ADMIT;
      return {};
    });
    const h = createPluginHarness({ tools: ['recon.note'] });
    try {
      h.record('root', { id: 'syn1', type: 'synthetic', text: notice });
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message')).toHaveLength(1);
      await h.prompt({ sessionID: 'root', messageID: 'u2', text: 'next', record: false });
      expect(visibleVersions.at(-1)).toBe('v1');
      await h.event('session.compaction.ended', { sessionID: 'root' });
      await h.prompt({ sessionID: 'root', messageID: 'u3', text: 'after', record: false });
      expect(visibleVersions.at(-1)).toBeUndefined();
      // The synthetic state survived compaction: no second chat.message for the same canonical id.
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('chat.message').filter(c => c.input.messageID === 'syn1')).toHaveLength(1);
    } finally { control.restore(); h.dispose(); }
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 9. Retry (R2-01)
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 9: retry de-duplication and auxiliary constraints', () => {
  const eventModel = (h: PluginHarness, control: ReturnType<typeof mockControl>) => {
    const calls = control.calls.filter(c => c.operation === 'model.event').map(c => c.input);
    return calls;
  };

  it('reports retry parts for decision.retry false and refuses免扣 when identity is empty', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(1);
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: false, error: { type: 'provider', message: 'server error', status: 503 } });
      await settle();
      expect(control.ops('model.event').map(c => c.input)).toContainEqual({ kind: 'retry_part', attempt: 1, statusCode: 503, errorName: 'APIError', hint: 'server_error' });
      expect(h.controller.inspect.pendingRetry.size).toBe(0);
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(2);
      // Empty assistantMessageID (no canonical pending assistant) cannot免扣.
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.size).toBe(0);
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(3);
    } finally { control.restore(); h.dispose(); }
  });

  it('accepts a full event-source or canonical-source retry identity and consumes it with Math.min output cap', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 1 });
      await h.event('session.retry.scheduled', { sessionID: 'root', assistantMessageID: 'a1', attempt: 1, at: 5000, error: { type: 'provider', status: 503, message: 'server error' } }, { seq: 2 });
      await settle();
      expect(h.controller.inspect.activeAdmission.get('root')).toMatchObject({ assistantMessageID: 'a1', scheduledAssistantID: 'a1', scheduledAttempt: 1 });
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true, error: { type: 'provider', status: 503, message: 'server error' } });
      expect(h.controller.inspect.pendingRetry.get('root')).toMatchObject({ admitNo: 1, assistantMessageID: 'a1', attempt: 1 });
      const ev = await h.context({ sessionID: 'root', model: MODEL, maxTokens: 500 });
      expect(control.ops('model.call')).toHaveLength(1);
      expect(ev.options.maxTokens).toBe(100);
      expect(h.controller.inspect.pendingRetry.size).toBe(0);
    } finally { control.restore(); h.dispose(); }
    const control2 = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h2 = createPluginHarness();
    try {
      h2.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h2.context({ sessionID: 'root', model: MODEL });
      h2.record('root', { id: 'a1', type: 'assistant', retry: { attempt: 1 }, time: { created: 50 } });
      await h2.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      expect(h2.controller.inspect.pendingRetry.get('root')).toMatchObject({ assistantMessageID: 'a1', attempt: 1 });
      const ev = await h2.context({ sessionID: 'root', model: MODEL, maxTokens: 50 });
      expect(control2.ops('model.call')).toHaveLength(1);
      expect(ev.options.maxTokens).toBe(50);
    } finally { control2.restore(); h2.dispose(); }
  });

  it('forbids cross-source assistant/attempt mixing and same-trigger different-assistant reuse', async () => {
    // Event assistantMessageID a2 (after step.started) vs scheduled a1, canonical a2 retry attempt 2 -> attempt 1 must not免扣.
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 1 });
      await h.event('session.retry.scheduled', { sessionID: 'root', assistantMessageID: 'a1', attempt: 1, at: 1 }, { seq: 2 });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a2', started: 2 }, { seq: 3 });
      h.record('root', { id: 'a2', type: 'assistant', retry: { attempt: 2 }, time: { created: 60 } });
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.get('root')).toMatchObject({ assistantMessageID: 'a2', attempt: 1 });
      await h.context({ sessionID: 'root', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(2);
    } finally { control.restore(); h.dispose(); }
    // Canonical assistant a1 attempt 1, but retry hook attempt 2 -> no canonical source match, no event source.
    const control2 = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h2 = createPluginHarness();
    try {
      h2.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h2.context({ sessionID: 'root', model: MODEL });
      h2.record('root', { id: 'a1', type: 'assistant', retry: { attempt: 1 }, time: { created: 60 } });
      await h2.retry({ sessionID: 'root', model: MODEL, attempt: 2, retry: true });
      expect(h2.controller.inspect.pendingRetry.get('root')).toMatchObject({ assistantMessageID: 'a1', attempt: 2 });
      await h2.context({ sessionID: 'root', model: MODEL });
      expect(control2.ops('model.call')).toHaveLength(2);
    } finally { control2.restore(); h2.dispose(); }
    // Same trigger but a different canonical latest assistant a2.
    const control3 = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h3 = createPluginHarness();
    try {
      h3.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h3.context({ sessionID: 'root', model: MODEL });
      h3.record('root', { id: 'a1', type: 'assistant', retry: { attempt: 1 }, time: { created: 60 } });
      await h3.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      h3.record('root', { id: 'a2', type: 'assistant', retry: { attempt: 1 }, time: { created: 61 } });
      await h3.context({ sessionID: 'root', model: MODEL });
      expect(control3.ops('model.call')).toHaveLength(2);
    } finally { control3.restore(); h3.dispose(); }
  });

  it('isolates retries across sessions and rejects model/agent changes', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('A', { id: 'ua', type: 'user', text: 'go' });
      await h.context({ sessionID: 'A', model: MODEL });
      h.record('A', { id: 'aa', type: 'assistant', retry: { attempt: 1 }, time: { created: 60 } });
      await h.retry({ sessionID: 'A', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(true);
      h.record('B', { id: 'ub', type: 'user', text: 'go' });
      await h.context({ sessionID: 'B', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(2);
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(true);
      // Different model does not match the pending retry.
      await h.context({ sessionID: 'A', model: { providerID: 'p', id: 'm2' } });
      expect(control.ops('model.call')).toHaveLength(3);
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(false);
      // Different provider/agent too: establish a clean valid pending retry for MODEL first, then switch agent.
      await h.context({ sessionID: 'A', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(4);
      h.record('A', { id: 'aa2', type: 'assistant', retry: { attempt: 1 }, time: { created: 61 } });
      await h.retry({ sessionID: 'A', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(true);
      await h.context({ sessionID: 'A', agent: 'domain-solver', model: MODEL });
      expect(control.ops('model.call')).toHaveLength(5);
      expect(h.controller.inspect.pendingRetry.has('A')).toBe(false);
    } finally { control.restore(); h.dispose(); }
  });

  it('rejects missing/invalid admission output caps and applies Math.min on new admissions', async () => {
    let reply: any = ADMIT;
    const control = mockControl(call => call.operation === 'model.call' ? reply : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      const ev1 = await h.context({ sessionID: 'root', model: MODEL, maxTokens: 500 });
      expect(ev1.options.maxTokens).toBe(100);
      const ev2 = await h.context({ sessionID: 'root', model: MODEL, maxTokens: 50 });
      expect(ev2.options.maxTokens).toBe(50);
      const ev3 = await h.context({ sessionID: 'root', model: MODEL });
      expect(ev3.options.maxTokens).toBe(100);
      for (const bad of [
        { admitNo: 1, maxOutputTokens: 0 }, { admitNo: 1, maxOutputTokens: -1 }, { admitNo: 1, maxOutputTokens: 1.5 },
        { admitNo: 1, maxOutputTokens: '100' }, { admitNo: 1 }, { admitNo: 0, maxOutputTokens: 100 },
        { admitNo: '1', maxOutputTokens: 100 }, { maxOutputTokens: 100 }, null
      ]) {
        reply = bad;
        await expect(h.context({ sessionID: 'root', model: MODEL }), JSON.stringify(bad)).rejects.toThrow('denied: control reply');
      }
    } finally { control.restore(); h.dispose(); }
  });

  it('disables title/generate and enforces compaction admission and context-disabled refusal', async () => {
    const h = createPluginHarness({ tools: ['recon.note'] });
    await expect(h.controller.onTitle()).rejects.toThrow('denied: auxiliary title disabled');
    await expect(h.controller.onGenerate()).rejects.toThrow('denied: auxiliary generate disabled');
    const control = mockControl(call => {
      if (call.operation === 'context.prepare') return { version: 'v1', text: '[CTX]' };
      if (call.operation === 'model.call') return ADMIT;
      return {};
    });
    try {
      const ev = await h.compaction({ sessionID: 'root', agent: 'coordinator', model: MODEL, maxTokens: 500 });
      expect(ev.system).toContainEqual({ type: 'text', text: '[CTX]' });
      expect(ev.options.maxTokens).toBe(100);
      const calls = control.calls.map(c => ({ op: c.operation, input: c.input }));
      expect(calls).toContainEqual({ op: 'context.prepare', input: { placement: 'compacting' } });
      expect(calls).toContainEqual({ op: 'model.call', input: { agent: 'coordinator', provider: 'p', model: 'm', requestMessageIDs: [], contextDeliveries: [] } });
      control.spy.mockImplementation(async (_url, init) => {
        const call = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ result: call.operation === 'context.prepare' ? { version: 'v1', text: '' } : { maxOutputTokens: 0 } }), { status: 200 });
      });
      await expect(h.compaction({ sessionID: 'root', agent: 'coordinator', model: MODEL })).rejects.toThrow('denied: control reply');
    } finally { control.restore(); h.dispose(); }
    const disabled = createPluginHarness({ tools: [] });
    try {
      await expect(disabled.compaction({ sessionID: 'root', agent: 'coordinator', model: MODEL })).rejects.toThrow('denied: compaction disabled');
    } finally { disabled.dispose(); }
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 10. Events (R2-04)
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 10: event projection, tool lifecycle and late-event isolation', () => {
  const eventCalls = (control: ReturnType<typeof mockControl>, operation: string) => control.ops(operation).map(c => c.input);

  it('updates session agents on created/agent.selected and clears all session state on session.deleted', async () => {
    let contextVersion = 0;
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : call.operation === 'context.prepare' ? { version: `v${++contextVersion}`, text: '[CTX]' } : {});
    const h = createPluginHarness({ tools: ['recon.note', 'workspace.read'] });
    try {
      await h.event('session.created', { sessionID: 'root', agent: 'domain-solver' });
      await h.prompt({ sessionID: 'root', messageID: 'u1', text: 'x', record: false });
      expect(control.ops('chat.message').at(-1)!.input.agent).toBe('domain-solver');
      await h.event('session.agent.selected', { sessionID: 'root', agent: 'verifier' });
      await h.prompt({ sessionID: 'root', messageID: 'u2', text: 'x', record: false });
      expect(control.ops('chat.message').at(-1)!.input.agent).toBe('verifier');
      // Pending tool call, active admission and pending context are all cleared by session.deleted.
      await h.toolBefore({ sessionID: 'root', tool: 'workspace.read', callID: 'c1', input: { path: 'materials/a' } });
      h.record('root', { id: 'u3', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.prompt({ sessionID: 'root', messageID: 'u4', text: 'later', record: false });
      expect(h.controller.inspect.pendingCalls.size).toBe(1);
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
      expect(h.controller.inspect.pendingContext.has('root')).toBe(true);
      await h.event('session.deleted', { sessionID: 'root' });
      expect(h.controller.inspect.pendingCalls.size).toBe(0);
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      expect(h.controller.inspect.pendingContext.size).toBe(0);
      await expect(h.executeTool('workspace.read', { path: 'materials/a' }, { sessionID: 'root', callID: 'c1' })).rejects.toThrow('missing trusted call');
    } finally { control.restore(); h.dispose(); }
  });

  it('maps step.started/stream deltas/tool input events and throttles activity without reading delta text', async () => {
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      // Admit one model call so active admission exists for step.started.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 123, system: 'SECRET' }, { seq: 12 });
      await settle();
      const events = eventCalls(control, 'model.event');
      expect(events).toContainEqual({ kind: 'message', messageID: 'a1', created: 123 });
      expect(events).toContainEqual({ kind: 'status', status: 'busy' });
      expect(h.controller.inspect.activeAdmission.get('root')).toMatchObject({ assistantMessageID: 'a1', hasStepStarted: true, stepTerminalObserved: false, minDurableSeq: 12 });
      // Each part type is reported on its own session so the 200ms throttle cannot merge them.
      const types: Array<[string, Record<string, unknown>, string]> = [
        ['session.step.first-token', { assistantMessageID: 'a1' }, 'first-token'],
        ['session.text.delta', { assistantMessageID: 'a1', delta: 'SECRET' }, 'delta'],
        ['session.reasoning.delta', { assistantMessageID: 'a1', delta: 'SECRET' }, 'reasoning'],
        ['session.tool.input.started', { assistantMessageID: 'a1', id: 'c1', name: 'workspace.read' }, 'tool-call-delta'],
        ['session.tool.input.delta', { assistantMessageID: 'a1', id: 'c1', delta: 'SECRET' }, 'tool-call-delta'],
        ['session.tool.input.ended', { assistantMessageID: 'a1', id: 'c1', text: 'SECRET' }, 'tool-call-delta']
      ];
      for (let i = 0; i < types.length; i++) {
        const [type, data, partType] = types[i]!;
        await h.event(type, { sessionID: `s${i}`, ...data });
        await wait(250);
        expect(eventCalls(control, 'model.event')).toContainEqual({ kind: 'stream_activity', messageID: 'a1', partType });
      }
      expect(JSON.stringify(eventCalls(control, 'model.event'))).not.toContain('SECRET');
      // Repeated deltas on one session are throttled into at most one pending report.
      const before = eventCalls(control, 'model.event').length;
      for (let i = 0; i < 4; i++) await h.event('session.tool.input.delta', { sessionID: 'throttle', assistantMessageID: 'a1', id: 'c1' });
      expect(eventCalls(control, 'model.event').length).toBe(before + 1);
      await wait(250);
      expect(eventCalls(control, 'model.event').length).toBe(before + 2);
    } finally { control.restore(); h.dispose(); }
  });

  it('maps step.ended/step.failed, retry.scheduled and execution terminal events with exact fields and ordering', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 10 });
      await h.event('session.retry.scheduled', { sessionID: 'root', assistantMessageID: 'a1', attempt: 2, at: 5000, error: { type: 'provider', status: 503, message: 'rate limit exceeded' } }, { seq: 11 });
      await settle();
      expect(eventCalls(control, 'model.event')).toContainEqual({ kind: 'status', status: 'retry', messageID: 'a1', attempt: 2, next: 5000, statusCode: 503, hint: 'rate_limit' });
      await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: 'a1', finish: 'stop', tokens: { input: 1, output: 2, reasoning: 3, extra: 4 } }, { created: 999, seq: 13 });
      await settle();
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      expect(eventCalls(control, 'model.event')).toContainEqual({ kind: 'message', messageID: 'a1', completed: 999, finish: 'stop', tokens: { input: 1, output: 2, reasoning: 3 } });
      // step.failed sends message error facts and session_error.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a2', started: 1 }, { seq: 20 });
      await h.event('session.step.failed', { sessionID: 'root', assistantMessageID: 'a2', error: { type: 'provider', status: 503, message: 'x' }, tokens: { input: 1, output: 2, reasoning: 3 } }, { created: 1000, seq: 21 });
      await settle();
      const events = eventCalls(control, 'model.event');
      expect(events).toContainEqual({ kind: 'message', messageID: 'a2', completed: 1000, errorName: 'APIError', statusCode: 503, tokens: { input: 1, output: 2, reasoning: 3 } });
      expect(events).toContainEqual({ kind: 'session_error', errorName: 'APIError', statusCode: 503 });
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      // execution.failed clears pendingCalls, sends session_error then idle.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a3', started: 1 }, { seq: 30 });
      await h.toolBefore({ sessionID: 'root', tool: 'workspace.read', callID: 'c1', input: { path: 'materials/a' } });
      control.calls.length = 0;
      await h.event('session.execution.failed', { sessionID: 'root', error: { type: 'provider', status: 503 } }, { seq: 31 });
      await settle();
      expect(h.controller.inspect.pendingCalls.size).toBe(0);
      const failedEvents = eventCalls(control, 'model.event');
      expect(failedEvents.slice(0, 2)).toEqual([
        { kind: 'session_error', errorName: 'APIError', statusCode: 503 },
        { kind: 'status', status: 'idle' }
      ]);
      // execution.interrupted sends MessageAbortedError with reason then idle.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a4', started: 1 }, { seq: 40 });
      control.calls.length = 0;
      await h.event('session.execution.interrupted', { sessionID: 'root', reason: 'user_cancelled' }, { seq: 41 });
      await settle();
      expect(eventCalls(control, 'model.event').slice(0, 2)).toEqual([
        { kind: 'session_error', errorName: 'MessageAbortedError', reason: 'user_cancelled' },
        { kind: 'status', status: 'idle' }
      ]);
      // execution.succeeded clears admission and sends idle once.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a5', started: 1 }, { seq: 50 });
      control.calls.length = 0;
      await h.event('session.execution.succeeded', { sessionID: 'root' }, { seq: 51 });
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(eventCalls(control, 'model.event')).toEqual([{ kind: 'status', status: 'idle' }]);
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      // A new execution clears the idle dedupe.
      await h.event('session.execution.started', { sessionID: 'root' });
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(eventCalls(control, 'model.event').filter(e => e.kind === 'status' && e.status === 'idle')).toHaveLength(2);
    } finally { control.restore(); h.dispose(); }
  });

  it('forwards tool.called/success/failed terminal process events and refuses to guess a missing name', async () => {
    const control = mockControl();
    const h = createPluginHarness();
    try {
      const call = async (tool: string | undefined, terminal: 'success' | 'failed', data: Record<string, unknown> = {}) => {
        if (tool !== undefined) await h.event('session.tool.input.started', { sessionID: 'root', assistantMessageID: 'a1', id: 'c1', name: tool });
        await h.event('session.tool.called', { sessionID: 'root', assistantMessageID: 'a1', id: 'c1', input: { path: 'x' } });
        await h.event(`session.tool.${terminal}`, { sessionID: 'root', assistantMessageID: 'a1', id: 'c1', ...data });
        await settle();
      };
      await call('workspace.read', 'success', { content: [{ type: 'text', text: 'output text' }] });
      expect(eventCalls(control, 'process.event').at(-2)!.part.state).toEqual({ status: 'running', input: { path: 'x' } });
      expect(eventCalls(control, 'process.event').at(-1)!.part.state).toEqual({ status: 'completed', input: { path: 'x' }, output: 'output text' });
      await call('ctf_workspace_read', 'success', { content: [{ type: 'text', text: 'managed body' }] });
      expect(eventCalls(control, 'process.event').at(-1)!.part.state).toEqual({ status: 'completed', input: { path: 'x' } });
      await call('subagent', 'failed', { error: { message: 'child failed' } });
      const tail = control.calls.filter(c => c.operation === 'process.event' || c.operation === 'task.event').slice(-2);
      expect(tail.map(c => c.operation)).toEqual(['process.event', 'task.event']);
      expect(tail[0]!.input.part.state).toEqual({ status: 'error', input: { path: 'x' }, error: 'child failed' });
      expect(tail[1]!.input).toEqual({ callID: 'c1', state: 'error', error: 'child failed' });
      const before = control.ops('process.event').length;
      await h.event('session.tool.success', { sessionID: 'root', assistantMessageID: 'a1', id: 'unknown', content: [{ type: 'text', text: 'body' }] });
      await settle();
      expect(control.ops('process.event')).toHaveLength(before);
    } finally { control.restore(); h.dispose(); }
  });

  it('blocks late execution.* events by durable seq after step.started advances minDurableSeq', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 12 });
      await settle();
      control.calls.length = 0;
      for (const type of ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']) {
        await h.event(type, { sessionID: 'root', reason: 'late', error: { type: 'provider', status: 503 } }, { seq: 11 });
      }
      await settle();
      expect(eventCalls(control, 'model.event')).toEqual([]);
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
      // A newer seq is accepted and clears the admission.
      await h.event('session.execution.succeeded', { sessionID: 'root' }, { seq: 13 });
      await settle();
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      expect(eventCalls(control, 'model.event')).toEqual([{ kind: 'status', status: 'idle' }]);
    } finally { control.restore(); h.dispose(); }
  });

  it('never clears or settles a new admission on a seq-less session.idle until the step terminal was observed', async () => {
    const control = mockControl(call => call.operation === 'model.call' ? ADMIT : {});
    const h = createPluginHarness();
    try {
      h.record('root', { id: 'u1', type: 'user', text: 'go' });
      await h.context({ sessionID: 'root', model: MODEL });
      h.record('root', { id: 'a1', type: 'assistant', retry: { attempt: 1 }, time: { created: 50 } });
      await h.retry({ sessionID: 'root', model: MODEL, attempt: 1, retry: true });
      expect(h.controller.inspect.pendingRetry.has('root')).toBe(true);
      control.calls.length = 0;
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
      expect(h.controller.inspect.pendingRetry.has('root')).toBe(true);
      expect(eventCalls(control, 'model.event')).toEqual([]);
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1 }, { seq: 12 });
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
      expect(eventCalls(control, 'model.event').filter(e => e.kind === 'status' && e.status === 'idle')).toEqual([]);
      await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: 'a1', finish: 'stop' }, { created: 2, seq: 13 });
      await h.event('session.idle', { sessionID: 'root' });
      await settle();
      expect(h.controller.inspect.activeAdmission.size).toBe(0);
      expect(eventCalls(control, 'model.event').filter(e => e.kind === 'status' && e.status === 'idle')).toHaveLength(1);
      // Late step events for a different assistantMessageID do not clear the current admission.
      await h.context({ sessionID: 'root', model: MODEL });
      await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a2', started: 3 }, { seq: 20 });
      await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: 'old', finish: 'stop' }, { created: 4, seq: 21 });
      expect(h.controller.inspect.activeAdmission.has('root')).toBe(true);
    } finally { control.restore(); h.dispose(); }
  });

  it('keeps the host idle check active for live tool-call-delta activity', () => {
    const tracker = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: 10_000, modelStreamIdleTimeoutMs: 1_000, maxProviderRetries: 0, maxChildReliabilityStops: 0 });
    tracker.start({ admitNo: 1, sessionID: 'root', role: 'coordinator', provider: 'p', model: 'm', userMessageID: 'u1' }, 0);
    tracker.event('root', { kind: 'stream_activity', messageID: 'a1', partType: TOOL_CALL_DELTA }, 500);
    expect(tracker.snapshot()[0]).toMatchObject({ lastActivityAt: 500, firstActivityAt: 500 });
    expect(tracker.check(undefined, 500 + 999)).toBeUndefined();
    expect(tracker.check(undefined, 500 + 1_000)).toBe('model_stream_stalled');
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 11. Dispatch (R2-05)
// -----------------------------------------------------------------------------------------------------------------

function dispatchFixture() {
  const dir = tempDir('v15-dispatch-');
  const materialsDir = join(dir, 'X', 'materials');
  mkdirSync(materialsDir, { recursive: true });
  const identities: Record<string, any> = {};
  const parentMessages: Record<string, any[]> = {};
  const store = new ExperienceStore(join(dir, 'experience.sqlite'));
  cleanups.push(() => store.close());
  const client = {
    session: {
      get: async ({ sessionID }: any) => ({ data: identities[sessionID] }),
      messages: async ({ sessionID }: any) => ({ data: parentMessages[sessionID] ?? [] }),
      children: async () => ({ data: [] }),
      abort: async () => ({ data: true }),
      promptAsync: async () => ({ data: undefined })
    }
  };
  const c = new ControlService({
    client: client as never, runId: 'run', experienceStore: store,
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 10 },
    expiresAt: Date.now() + 600_000, workdir: join(dir, 'opencode'), skillRoot: join(dir, 'skills'),
    challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir }] as never
  });
  cleanups.push(() => c.stopAll('cleanup'));
  c.bindRoot('root');
  return { c, identities, parentMessages, dir, store };
}

async function assignAndDispatch(f: ReturnType<typeof dispatchFixture>, options: { callID?: string; tool?: 'subagent' | 'task'; args?: Record<string, unknown> } = {}) {
  const callID = options.callID ?? 'disp1';
  const tool = options.tool ?? 'subagent';
  await f.c.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'X' }, callID: `assign-${callID}`, messageID: 'm-assign' });
  const approval = await f.c.handle('root', 'tool.before', { tool, callID, args: options.args ?? { agent: 'domain-solver', description: 'work', prompt: 'go' } }) as any;
  const exec = f.c.audit.findLast((a: any) => a.op === 'task.execution' && (a.detail as any).callID === callID)!;
  const ref = (exec.detail as any).ref as string;
  return { approval, ref, callID, tool };
}

describe('V15 group 11: dispatch binding, correlation and completion replay', () => {
  it('normalizes v2/v1 native dispatch arguments and refuses synonym conflicts', () => {
    expect(normalizeNativeToolArgs('subagent', { agent: 'domain-solver', sessionID: 's', description: 'd', prompt: 'p' })).toEqual({
      subagent_type: 'domain-solver', task_id: 's', description: 'd', prompt: 'p', background: true
    });
    expect(normalizeNativeToolArgs('subagent', { agent: 'domain-solver', background: true })).toMatchObject({ subagent_type: 'domain-solver', background: true });
    expect(() => normalizeNativeToolArgs('subagent', { agent: 'domain-solver', background: false })).toThrow(/subagent always runs in the background/);
    expect(normalizeNativeToolArgs('task', { agent: 'domain-solver', sessionID: 's', background: false })).toMatchObject({ subagent_type: 'domain-solver', task_id: 's', background: false });
    expect(normalizeNativeToolArgs('task', { subagent_type: 'domain-solver', task_id: 's' })).toEqual({ subagent_type: 'domain-solver', task_id: 's' });
    for (const [tool, args] of [
      ['subagent', { agent: 'domain-solver', subagent_type: 'verifier' }],
      ['subagent', { sessionID: 'a', task_id: 'b' }],
      ['task', { agent: 'domain-solver', subagent_type: 'verifier' }],
      ['read', { path: 'a', filePath: 'b' }],
      ['skill', { id: 'a', name: 'b' }]
    ] as const) expect(() => normalizeNativeToolArgs(tool, args), `${tool} ${JSON.stringify(args)}`).toThrow(/native arguments/);
    expect(normalizeNativeToolArgs('read', { path: 'skills/x' })).toEqual({ filePath: 'skills/x' });
    expect(normalizeNativeToolArgs('skill', { id: 'x' })).toEqual({ name: 'x' });
    expect(normalizeNativeToolArgs('skill', { id: 'x', name: 'x' })).toEqual({ name: 'x' });
  });

  it('writes the host-approved description on execute.before and normalizes execute.after metadata with conflict refusal', async () => {
    const h = createPluginHarness();
    const control = mockControl(call => {
      if (call.operation === 'tool.before') return { taskDescription: '[ctf:ref-1]', taskBackground: true };
      if (call.operation === 'tool.after') return {};
      return {};
    });
    try {
      for (const tool of ['subagent', 'task']) {
        const args = { agent: 'domain-solver', description: 'current', prompt: 'prompt stays' };
        await h.toolBefore({ sessionID: 'root', tool, callID: `c-${tool}`, input: args });
        expect(args).toEqual({ agent: 'domain-solver', description: '[ctf:ref-1]', prompt: 'prompt stays' });
      }
      const after = await h.toolAfter({ sessionID: 'root', tool: 'subagent', callID: 'c1', output: 'native', metadata: { sessionId: 'child', parentSessionId: 'root' } });
      expect(control.ops('tool.after').at(-1)!.input).toMatchObject({ tool: 'subagent', callID: 'c1', metadata: { sessionID: 'child', parentSessionId: 'root' }, output: 'native' });
      expect(control.ops('tool.after').at(-1)!.input.metadata).toEqual({ sessionID: 'child', parentSessionId: 'root' });
      await h.toolAfter({ sessionID: 'root', tool: 'subagent', callID: 'c2', output: 'native', metadata: { sessionID: 'child' }, resultOutput: { sessionId: 'child', extra: 1 } });
      expect(control.ops('tool.after').at(-1)!.input.metadata).toEqual({ sessionID: 'child', extra: 1 });
      await expect(h.toolAfter({ sessionID: 'root', tool: 'subagent', callID: 'c3', output: 'native', metadata: { sessionID: 'a', sessionId: 'b' } })).rejects.toThrow('conflicting session identity');
      await expect(h.toolAfter({ sessionID: 'root', tool: 'subagent', callID: 'c4', output: 'native', metadata: { sessionID: 'a' }, resultOutput: { sessionId: 'b' } })).rejects.toThrow('conflicting session identity');
      await h.toolAfterError({ sessionID: 'root', tool: 'subagent', callID: 'err1', message: 'boom' });
      expect(control.ops('task.event').at(-1)!.input).toEqual({ callID: 'err1', state: 'error', error: 'boom' });
      await h.toolAfterError({ sessionID: 'root', tool: 'task', callID: 'err2', message: 'boom2' });
      expect(control.ops('task.event').at(-1)!.input).toEqual({ callID: 'err2', state: 'error', error: 'boom2' });
    } finally { control.restore(); h.dispose(); }
  });

  it('recognizes subagent/task in ControlService toolAfter and refuses sessionID/sessionId conflicts', async () => {
    for (const tool of ['subagent', 'task'] as const) {
      const f = dispatchFixture();
      const { callID } = await assignAndDispatch(f, { tool });
      await expect(f.c.handle('root', 'tool.after', { tool, callID, metadata: { sessionID: 'a', sessionId: 'b' }, output: '' })).rejects.toThrow(/completion correlation/);
      await f.c.handle('root', 'tool.after', { tool, callID, metadata: { sessionID: 'childA' }, output: 'native' });
      const correlate = f.c.audit.findLast((a: any) => a.op === 'task.correlate')!;
      expect(correlate.detail).toMatchObject({ callID, childSessionID: 'childA', childBoundToCaller: false });
      await expect(f.c.handle('root', 'tool.before', { tool, callID: `${callID}-bad`, args: { agent: 'domain-solver', subagent_type: 'verifier' } })).rejects.toThrow(/native arguments/);
    }
  });

  it('binds a child from pre-tool.after only with one running matching part and all four server-side facts', async () => {
    const setup = async () => {
      const f = dispatchFixture();
      const d = await assignAndDispatch(f);
      f.identities.child = { parentID: 'root', agent: 'domain-solver', title: d.approval.taskDescription };
      f.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: d.callID,
        state: { status: 'running', input: { description: d.approval.taskDescription } } }] }];
      return { ...f, ...d };
    };
    const ok = await setup();
    await ok.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    expect(ok.c.bindings.has('child')).toBe(true);
    expect(ok.c.audit.findLast((a: any) => a.op === 'bind' && a.sessionID === 'child')!.detail).toMatchObject({ via: 'dispatch', sdkParentID: 'root', sdkAgent: 'domain-solver', callID: ok.callID });
    // Main path uses the metadata sessionID and does not require the four facts.
    const main = dispatchFixture();
    const d = await assignAndDispatch(main);
    main.identities.child = { parentID: 'root', agent: 'domain-solver', title: 'any title' };
    main.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: d.callID,
      state: { status: 'completed', metadata: { sessionID: 'child' } } }] }];
    await main.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    expect(main.c.bindings.has('child')).toBe(true);
    const negatives: Array<[string, (f: Awaited<ReturnType<typeof setup>>) => void]> = [
      ['wrong parent', f => { f.identities.child.parentID = 'other'; }],
      ['wrong agent', f => { f.identities.child.agent = 'verifier'; }],
      ['missing ref in title', f => { f.identities.child.title = 'no ref'; }],
      ['description differs from title', f => { f.parentMessages.root![0].parts[0].state.input.description = 'different'; }],
      ['part not running', f => { f.parentMessages.root![0].parts[0].state.status = 'completed'; }],
      ['two matching parts', f => { f.parentMessages.root![0].parts.push(structuredClone(f.parentMessages.root![0].parts[0])); }],
      ['conflicting metadata', f => { f.parentMessages.root![0].parts[0].state = { status: 'completed', metadata: { sessionID: 'child', sessionId: 'other' } }; }]
    ];
    for (const [name, mutate] of negatives) {
      const f = await setup();
      mutate(f);
      await expect(f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' }), name).rejects.toThrow(/unbound session/);
      expect(f.c.bindings.has('child'), name).toBe(false);
    }
  });

  it('ends starting and resumed running background executions on task.event error', async () => {
    // Starting failure.
    const starting = dispatchFixture();
    const d0 = await assignAndDispatch(starting, { callID: 'start1' });
    await starting.c.handle('root', 'task.event', { callID: d0.callID, state: 'error', error: 'boom' });
    expect(starting.c.executionSnapshot().find((e: any) => e.callID === d0.callID)).toMatchObject({ state: 'failed', delivered: true, delivery: 'stop_reply', result: 'boom' });
    expect(starting.c.audit.some((a: any) => a.op === 'task.start.failed' && a.detail.ref === d0.ref)).toBe(true);
    // Resumed running failure.
    const f = dispatchFixture();
    const d = await assignAndDispatch(f, { callID: 'disp1' });
    f.identities.child = { parentID: 'root', agent: 'domain-solver', title: d.approval.taskDescription };
    f.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: d.callID, state: { status: 'running', input: { description: d.approval.taskDescription } } }] }];
    await f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
    f.parentMessages.child = [
      { info: { id: 'u-child', sessionID: 'child', role: 'user' }, parts: [] },
      { info: { id: 'a-child', sessionID: 'child', role: 'assistant', parentID: 'u-child', finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'report' }] }
    ];
    const notice = backgroundResult({ sessionID: 'child', state: 'completed', description: `[ctf:${d.ref}]`, body: 'report' });
    await f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'n1', parts: [{ type: 'text', synthetic: true, text: notice }] });
    const resumed = await f.c.handle('root', 'tool.before', { tool: 'subagent', callID: 'resume1', args: { agent: 'domain-solver', sessionID: 'child', description: 'again', prompt: 'again' } }) as any;
    expect(resumed).toMatchObject({ allowed: true, taskBackground: true });
    const resumedRef = (f.c.audit.findLast((a: any) => a.op === 'task.execution' && a.detail.callID === 'resume1')!.detail as any).ref;
    expect(f.c.executionSnapshot().find((e: any) => e.callID === 'resume1')).toMatchObject({ state: 'running', childID: 'child' });
    await f.c.handle('root', 'task.event', { callID: 'resume1', state: 'error', error: 'resume failed' });
    expect(f.c.executionSnapshot().find((e: any) => e.callID === 'resume1')).toMatchObject({ state: 'failed', result: 'resume failed' });
    expect(f.c.audit.some((a: any) => a.op === 'task.start.failed' && a.detail.ref === resumedRef)).toBe(true);
  });

  it('accepts both completion notice formats, replays the same message id idempotently and refuses a different id', async () => {
    const v1 = (ref: string, child = 'child') => `<task id="${child}" state="completed">\n<summary>Background task completed: [ctf:${ref}]</summary>\nreport\n</task>`;
    for (const format of ['v2', 'v1'] as const) {
      const f = dispatchFixture();
      const d = await assignAndDispatch(f);
      f.identities.child = { parentID: 'root', agent: 'domain-solver', title: d.approval.taskDescription };
      f.parentMessages.root = [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'subagent', callID: d.callID, state: { status: 'running', input: { description: d.approval.taskDescription } } }] }];
      await f.c.handle('child', 'chat.message', { agent: 'domain-solver', messageID: 'u-child' });
      f.parentMessages.child = [
        { info: { id: 'u-child', sessionID: 'child', role: 'user' }, parts: [] },
        { info: { id: 'a-child', sessionID: 'child', role: 'assistant', parentID: 'u-child', finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'report' }] }
      ];
      const text = format === 'v2' ? backgroundResult({ sessionID: 'child', state: 'completed', description: `[ctf:${d.ref}]`, body: 'report' }) : v1(d.ref);
      expect(parseCompletionNotice(text)?.ref).toBe(d.ref);
      const body = { agent: 'coordinator', messageID: 'n1', parts: [{ type: 'text', synthetic: true, text }] };
      const reply = await f.c.handle('root', 'chat.message', body) as any;
      expect(reply.completionDisplays).toHaveLength(1);
      expect(reply.completionDisplays[0]).toMatchObject({ ref: d.ref, role: 'domain-solver' });
      // Consume the notice through a root model.call, then replay the same canonical message id.
      await f.c.handle('root', 'model.call', { agent: 'coordinator', provider: 'p', model: 'm', messageID: 'u-root', requestMessageIDs: ['n1'], contextDeliveries: [] });
      expect(f.c.audit.some((a: any) => a.op === 'task.delivered' && a.detail.ref === d.ref)).toBe(true);
      const replay = await f.c.handle('root', 'chat.message', body) as any;
      expect(replay).toEqual(reply);
      expect(f.c.audit.some((a: any) => a.op === 'task.completion.replayed' && a.detail.messageID === 'n1')).toBe(true);
      expect(f.c.audit.filter((a: any) => a.op === 'task.completion')).toHaveLength(1);
      await expect(f.c.handle('root', 'chat.message', { ...body, messageID: 'n2' })).rejects.toThrow('duplicate completion');
      expect(f.c.audit.some((a: any) => a.op === 'task.completion.ignored' && a.detail.ref === d.ref)).toBe(true);
    }
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 12. Learning (R2-02 & SF-03)
// -----------------------------------------------------------------------------------------------------------------

describe('V15 group 12: learning config, idle terminal projections and usage reservation', () => {
  it('builds a strict native v2 learning config with tools: [], all skills denied and no solving agents', () => {
    const external = {
      model: 'p/m',
      providers: { p: { package: '@ai-sdk/openai-compatible', settings: { apiKey: '{env:K}', baseURL: 'http://127.0.0.1:1/v1' }, models: { m: { name: 'M' } } } },
      policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'p', effect: 'allow' }],
      agents: { 'domain-solver': { request: { body: { temperature: 0.2 } }, system: 'solve prompt' } }
    };
    const config = learningServerConfig(external, { package: '/plugin', options: { controlUrl: 'http://127.0.0.1:1/control', controlToken: 'x'.repeat(40), tools: [] } });
    expect(() => assertV2ConfigStrict(config)).not.toThrow();
    expect((config.plugins as any)[0].options.tools).toEqual([]);
    expect(config.policies).toEqual([
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'p', effect: 'allow' },
      { action: 'skill.use', resource: '*', effect: 'deny' }
    ]);
    expect(config.permissions).toEqual([{ action: '*', resource: '*', effect: 'deny' }]);
    expect(Object.keys(config.agents!).sort()).toEqual(['build', 'compaction', 'explore', 'general', 'plan', 'reference', 'summary', 'title'].sort());
    expect(config.agents!['domain-solver']).toBeUndefined();
    expect(config.agents!.reference).toMatchObject({ mode: 'primary', steps: 1, permissions: [{ action: '*', resource: '*', effect: 'deny' }] });
    expect(config.agents!.build).toEqual({ disabled: true });
    expect(config.compaction).toEqual({ auto: false });
  });

  it('R2-02 (a) fills missing time.completed of an errored assistant from idle.time.created and marks completedFromIdle', () => {
    const raw = [
      user('u1', 'go', 1),
      { id: 'a1', type: 'assistant', parentID: 'u1', finish: 'error', error: { type: 'provider', status: 503, message: 'failed' }, time: { created: 10 }, content: [{ type: 'text', text: 'partial' }] },
      { id: 'i1', type: 'idle', outcome: 'failed', time: { created: 20 }, error: { type: 'provider', status: 503, message: 'failed' } }
    ];
    const messages = normalizeV2Messages('s', raw);
    expect(messages).toHaveLength(2);
    expect(messages[1]!.info).toMatchObject({ id: 'a1', time: { created: 10, completed: 20 }, completedFromIdle: true, error: { name: 'APIError', data: { statusCode: 503 } } });
    expect(classifyRootResult(messages as any)).toMatchObject({ assistantMessageID: 'a1', assistantCompleted: 20, completed: true, hasError: true, reason: 'error' });
    // An already finite completed time is preserved; a non-finite idle time does not fill.
    const kept = normalizeV2Messages('s', [user('u1', 'go', 1), { id: 'a1', type: 'assistant', error: { type: 'provider' }, time: { created: 10, completed: 15 } }, { id: 'i1', type: 'idle', outcome: 'failed', time: { created: 20 } }]);
    expect(kept[1]!.info).toMatchObject({ time: { created: 10, completed: 15 } });
    expect(kept[1]!.info.completedFromIdle).toBeUndefined();
    const noTime = normalizeV2Messages('s', [user('u1', 'go', 1), { id: 'a1', type: 'assistant', error: { type: 'provider' }, time: { created: 10 } }, { id: 'i1', type: 'idle', outcome: 'failed' }]);
    expect(noTime[1]!.info.time.completed).toBeUndefined();
    expect(noTime[1]!.info.completedFromIdle).toBeUndefined();
  });

  it('R2-02 (b) projects a terminal assistant from a failed/interrupted idle record when no errored assistant exists', () => {
    const failed = normalizeV2Messages('s', [user('u1', 'go', 1), { id: 'i1', type: 'idle', outcome: 'failed', time: { created: 20 }, error: { type: 'provider', status: 503, message: 'failed' } }]);
    expect(failed[1]).toMatchObject({ info: { id: 'i1', role: 'assistant', parentID: 'u1', finish: 'error', sourceKind: 'idle',
      error: { name: 'APIError', data: { statusCode: 503, message: 'failed' } }, time: { created: 20, completed: 20 } }, parts: [] });
    expect(classifyRootResult(failed as any)).toMatchObject({ assistantMessageID: 'i1', assistantCompleted: 20, completed: true, hasError: true, reason: 'error' });
    const interrupted = normalizeV2Messages('s', [synthetic('s1', 'notice', 1), { id: 'i2', type: 'idle', outcome: 'interrupted', time: { created: 21 } }]);
    expect(interrupted[1]).toMatchObject({ info: { id: 'i2', parentID: 's1', finish: 'error', sourceKind: 'idle',
      error: { name: 'MessageAbortedError', data: { message: 'interrupted' } }, time: { created: 21, completed: 21 } }, parts: [] });
  });

  it('admits one learning request with positive admitNo 1 and the configured output limit', async () => {
    const dir = tempDir('v15-learning-');
    const store = new ExperienceStore(join(dir, 'memory.sqlite'));
    cleanups.push(() => store.close());
    const episode = store.saveDraft({ run_id: 'A', challenge_id: 'X', outcome: 'unknown', outcome_ref: ['unknown receipt'], end_reason: 'completed',
      input: { sources: [{ ref: 'execution:1', content: 'synthetic observation' }], experience_refs: [] } });
    let plugin: PluginHarness | undefined;
    let admitted: any;
    let capturedConfig: any;
    let calls = 0;
    startMock.start.mockImplementation(async (input: any) => {
      capturedConfig = input.config;
      plugin = createPluginHarness(hostPluginOptions(input.config));
      return { close: async () => {}, client: { session: {
        create: async () => ({ data: { id: 's1' } }),
        promptAsync: async () => {
          calls++;
          const ev = await plugin!.context({ sessionID: 's1', agent: 'reference', model: { providerID: 'local', id: 'script' }, messageID: 'u1', maxTokens: 100_000 });
          admitted = { maxTokens: ev.options.maxTokens, active: plugin!.controller.inspect.activeAdmission.get('s1') };
          // The learning RPC admits only once per session.
          await expect(plugin!.context({ sessionID: 's1', agent: 'reference', model: { providerID: 'local', id: 'script' }, messageID: 'u2', maxTokens: 100_000 })).rejects.toThrow(/learning budget/);
          throw new Error('stop after admission');
        }
      } } };
    });
    try {
      const report = await learnEpisodes({ store, episodes: [episode], directory: join(dir, 'learning'), config: { model: 'local/script' }, environment: {}, budget: { maxObservableTokens: 100_000, wallClockMs: 3000 } });
      expect(calls).toBe(1);
      expect(admitted.active).toMatchObject({ admitNo: 1 });
      expect(admitted.maxTokens).toBe(admitted.active.maxOutputTokens);
      expect(admitted.maxTokens).toBeGreaterThan(0);
      expect(admitted.maxTokens).toBeLessThanOrEqual(8000);
      expect(capturedConfig.plugins[0].options.tools).toEqual([]);
      expect(capturedConfig.agents.reference).toBeDefined();
      expect(capturedConfig.agents['domain-solver']).toBeUndefined();
      expect(report.requests).toBe(1);
    } finally { /* cleaned by afterEach */ }
  });

  it('keeps all-zero abort placeholders and errored answers unavailable without refunding reservations', async () => {
    const dir = tempDir('v15-learning-usage-');
    const store = new ExperienceStore(join(dir, 'memory.sqlite'));
    cleanups.push(() => store.close());
    const episode = store.saveDraft({ run_id: 'A', challenge_id: 'X', outcome: 'unknown', outcome_ref: ['unknown receipt'], end_reason: 'completed',
      input: { sources: [{ ref: 'execution:1', content: 'synthetic observation' }], experience_refs: [] } });
    startMock.start.mockImplementation(async (input: any) => {
      const plugin = createPluginHarness(hostPluginOptions(input.config));
      return { close: async () => {}, client: { session: {
        create: async () => ({ data: { id: 's1' } }),
        promptAsync: async () => { await plugin.context({ sessionID: 's1', agent: 'reference', model: { providerID: 'local', id: 'script' }, messageID: 'u1', maxTokens: 4096 }); },
        messages: async () => ({ data: [{ info: { role: 'assistant', time: { completed: 1 }, finish: 'stop', tokens: { input: 0, output: 0, reasoning: 0 } }, parts: [{ type: 'text', text: '' }] }] })
      } } };
    });
    const report = await learnEpisodes({ store, episodes: [episode], directory: join(dir, 'learning'), config: { model: 'local/script' }, environment: {}, budget: { maxObservableTokens: 100_000, wallClockMs: 3000 } });
    const saved = store.getEpisode(episode.episode_id)!;
    expect(report.usage).toMatchObject({ availability: 'unavailable', lowerBound: true });
    expect(report.reservedTokens).toBeGreaterThan(0);
    expect(saved.usage).toMatchObject({ availability: 'unavailable', reservedTokens: report.reservedTokens });
    expect(saved.episode_status).toBe('failed');
    // An errored assistant with reported tokens also stays unavailable and keeps its reservation.
    const episode2 = store.saveDraft({ run_id: 'B', challenge_id: 'Y', outcome: 'unknown', outcome_ref: ['unknown receipt'], end_reason: 'completed',
      input: { sources: [{ ref: 'execution:2', content: 'synthetic observation 2' }], experience_refs: [] } });
    startMock.start.mockImplementation(async (input: any) => {
      const plugin = createPluginHarness(hostPluginOptions(input.config));
      return { close: async () => {}, client: { session: {
        create: async () => ({ data: { id: 's2' } }),
        promptAsync: async () => { await plugin.context({ sessionID: 's2', agent: 'reference', model: { providerID: 'local', id: 'script' }, messageID: 'u1', maxTokens: 4096 }); },
        messages: async () => ({ data: [{ info: { role: 'assistant', time: { completed: 1 }, finish: 'error', error: { type: 'provider', message: 'failed' }, tokens: { input: 10, output: 20, reasoning: 0 } }, parts: [] }] })
      } } };
    });
    const report2 = await learnEpisodes({ store, episodes: [episode2], directory: join(dir, 'learning2'), config: { model: 'local/script' }, environment: {}, budget: { maxObservableTokens: 100_000, wallClockMs: 3000 } });
    const saved2 = store.getEpisode(episode2.episode_id)!;
    expect(report2.usage).toMatchObject({ availability: 'unavailable', lowerBound: true });
    expect(report2.reservedTokens).toBeGreaterThan(0);
    expect(saved2.usage).toMatchObject({ availability: 'unavailable', reservedTokens: report2.reservedTokens });
  });

  it('reads modelOutputLimit through parseModelRef + own keys for slash/variant refs across providers/provider and refuses compaction in learning mode', async () => {
    expect(modelOutputLimit({ model: 'p/a/b#variant', providers: { p: { models: { 'a/b': { limit: { output: 12000 } } } } } })).toBe(12000);
    expect(modelOutputLimit({ model: 'p/a/b#variant', provider: { p: { models: { 'a/b': { limit: { output: 13000 } } } } } })).toBe(13000);
    expect(modelOutputLimit({ model: 'p/m', providers: { p: { models: { m: { limit: { output: 7000 } } } } } })).toBe(7000);
    expect(modelOutputLimit({ model: 'p/toString', providers: { p: { models: { m: { limit: { output: 7000 } } } } } })).toBe(8000);
    expect(modelOutputLimit({ model: 'p/m', providers: { p: { models: { m: { limit: { output: 0 } } } } } })).toBe(8000);
    expect(modelOutputLimit({ model: 'bad' })).toBe(8000);
    expect(modelOutputLimit(null)).toBe(8000);
    const plugin = createPluginHarness({ tools: [] });
    try {
      await expect(plugin.compaction({ sessionID: 'root', agent: 'reference', model: MODEL })).rejects.toThrow('denied: compaction disabled');
    } finally { plugin.dispose(); }
  });
});

describe('V15 Group 13: L2-uncovered v2.5.1 runtime regressions', () => {
  it('exports default pluginModule from apps/opencode-plugin/src/index.ts for tsconfig path resolution', () => {
    expect(defaultPluginModule).toBe(pluginModule);
    expect((defaultPluginModule as { id?: string }).id).toBe(pluginId);
  });

  it('sends order=asc only on page 1 of session.messages and omits order when cursor is set', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const raw = {
      message: {
        list: vi.fn(async (input: Record<string, unknown>) => {
          calls.push({ ...input });
          if (input.cursor === undefined) {
            return { data: [{ id: 'm1', type: 'user', text: 'hi', time: { created: 1 } }], cursor: { next: 'cur-2' } };
          }
          return { data: [{ id: 'm2', type: 'assistant', agent: 'coordinator', finish: 'stop', content: [{ type: 'text', text: 'ok' }], time: { created: 2, completed: 3 } }], cursor: {} };
        })
      }
    } as unknown as RawOpenCodeClient;
    const client = wrapV2Client(raw, '/tmp');
    const res = await client.session.messages({ sessionID: 's1' });
    expect(res.data).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ sessionID: 's1', order: 'asc', limit: 100 });
    expect(calls[0]).not.toHaveProperty('cursor');
    expect(calls[1]).toMatchObject({ sessionID: 's1', cursor: 'cur-2', limit: 100 });
    expect(calls[1]).not.toHaveProperty('order');
  });

  it('reclassifies mid-stream timeout carrying httpStatusCode=200 only after real timing threshold, while rejecting 101/302/503 and 1ms network errors', () => {
    // 1) Genuine 200 OK mid-stream stall past idle threshold -> model_stream_stalled
    const tracker = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 0, maxChildReliabilityStops: null });
    tracker.start({ admitNo: 1, sessionID: 's1', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
    tracker.event('s1', { kind: 'stream_activity', messageID: 'a1', partType: 'delta' }, 1100);
    tracker.event('s1', { kind: 'retry_part', messageID: 'a1', attempt: 1, errorName: 'APIError', statusCode: 200, hint: 'sse read timeout' }, 2600);
    tracker.event('s1', { kind: 'session_error', errorName: 'APIError', statusCode: 200, hint: 'sse read timeout' }, 2600);
    expect(tracker.check(undefined, 2600)).toBe('model_stream_stalled');
    expect(tracker.snapshot()[0]?.outcome).toBe('stream_stalled');

    // 2) 1ms idle non-timeout network reset with statusCode 101, 200, 302 or null -> provider_error (never stream_stalled)
    for (const statusCode of [101, 200, 302, undefined] as const) {
      const fast = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 0, maxChildReliabilityStops: null });
      fast.start({ admitNo: 1, sessionID: 's-fast', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
      fast.event('s-fast', { kind: 'stream_activity', messageID: 'af', partType: 'delta' }, 1100);
      fast.event('s-fast', { kind: 'session_error', errorName: 'APIError', ...(statusCode !== undefined ? { statusCode } : {}), hint: 'econnreset' }, 1101);
      expect(fast.check(undefined, 1101)).toBe('provider_error');
    }

    // 3) 503 error stays provider_error with httpStatusCode=503
    const tracker503 = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 0, maxChildReliabilityStops: null });
    tracker503.start({ admitNo: 1, sessionID: 's2', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
    tracker503.event('s2', { kind: 'stream_activity', messageID: 'a2', partType: 'delta' }, 1100);
    tracker503.event('s2', { kind: 'session_error', errorName: 'APIError', statusCode: 503, hint: 'unavailable' }, 1400);
    expect(tracker503.check(undefined, 1400)).toBe('provider_error');
    expect(tracker503.snapshot()[0]?.httpStatusCode).toBe(503);

    // 4) Prior timeout retry never leaks timeoutHint into the next attempt's 1ms network reset (HTTP 200 or null)
    for (const statusCode of [200, undefined] as const) {
      const retryReset = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 1, maxChildReliabilityStops: null });
      retryReset.start({ admitNo: 1, sessionID: 's-rr', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
      retryReset.event('s-rr', { kind: 'stream_activity', messageID: 'a-rr', partType: 'delta' }, 1100);
      retryReset.event('s-rr', { kind: 'retry_part', messageID: 'a-rr', attempt: 1, errorName: 'APIError', ...(statusCode !== undefined ? { statusCode } : {}), hint: 'SSE read timed out' }, 2600);
      expect(retryReset.check(undefined, 2600)).toBeUndefined();
      retryReset.event('s-rr', { kind: 'stream_activity', messageID: 'a-rr', partType: 'delta' }, 2700);
      retryReset.event('s-rr', { kind: 'session_error', errorName: 'APIError', ...(statusCode !== undefined ? { statusCode } : {}), hint: 'SSE read failed: ECONNRESET' }, 2701);
      expect(retryReset.check(undefined, 2701)).toBe('provider_error');
    }

    // 5) Short idle limit (250ms) caps tolerance so a 1ms network reset stays provider_error
    const shortLimit = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 250, maxProviderRetries: 0, maxChildReliabilityStops: null });
    shortLimit.start({ admitNo: 1, sessionID: 's-short', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
    shortLimit.event('s-short', { kind: 'stream_activity', messageID: 'a-short', partType: 'delta' }, 1100);
    shortLimit.event('s-short', { kind: 'session_error', errorName: 'APIError', statusCode: 200, hint: 'SSE read failed: ECONNRESET' }, 1101);
    expect(shortLimit.check(undefined, 1101)).toBe('provider_error');
  });

  it('enforces disabled_providers over later allow * policies and rejects wildcard in enabled/disabled_providers', () => {
    const translated = translateExternalConfig({
      model: 'p/x',
      disabled_providers: ['p'],
      policies: [
        { action: 'provider.use', resource: 'p', effect: 'deny' },
        { action: 'provider.use', resource: '*', effect: 'allow' }
      ],
      providers: { p: { package: '@ai-sdk/openai-compatible', models: { x: { name: 'x' } } } }
    });
    expect(isModelAllowedByConfig(translated.effectiveAllowedModels, 'p/x')).toBe(false);
    expect(isProviderAllowedByPolicies(translated.v2.policies, 'p')).toBe(false);
    expect(translated.v2.policies.at(-1)).toEqual({ action: 'provider.use', resource: 'p', effect: 'deny' });

    expect(() => translateExternalConfig({
      model: 'p/x', enabled_providers: ['*'],
      providers: { p: { package: '@ai-sdk/openai-compatible', models: { x: { name: 'x' } } } }
    })).toThrow('blocked_configuration');
    expect(() => translateExternalConfig({
      model: 'p/x', disabled_providers: ['*'],
      providers: { p: { package: '@ai-sdk/openai-compatible', models: { x: { name: 'x' } } } }
    })).toThrow('blocked_configuration');
  });

  it('requires adjacent trigger timestamps to be strictly increasing for multi-synthetic batches (rejects [10,10,20] and [15,10,20])', () => {
    const build = (times: number[]) => [
      ...times.map((created, i) => ({ id: `syn-${i}`, type: 'synthetic', text: `n${i}`, time: { created } })),
      { id: 'a1', type: 'assistant', agent: 'coordinator', finish: 'stop', content: [{ type: 'text', text: 'done' }], time: { created: 30, completed: 35 } }
    ];
    const tied = normalizeV2Messages('s', build([10, 10, 20]));
    expect(tied.find(m => m.info.id === 'a1')?.info.parentID).toBeUndefined();
    expect(classifyRootResult(tied).completeness).toBe('unknown');

    const inverted = normalizeV2Messages('s', build([15, 10, 20]));
    expect(inverted.find(m => m.info.id === 'a1')?.info.parentID).toBeUndefined();
    expect(classifyRootResult(inverted).completeness).toBe('unknown');

    const monotonic = normalizeV2Messages('s', build([10, 15, 20]));
    expect(monotonic.find(m => m.info.id === 'a1')?.info.parentID).toBe('syn-2');
    expect(classifyRootResult(monotonic).completeness).toBe('complete');
  });

  it('rejects completed notices after localStop (first or later) and pairs native+host wake in either arrival order with single task.result/task.delivered', async () => {
    const setupIsolated = async () => {
      const dir = tempDir('v15-l2-wake-');
      const materialsDir = join(dir, 'materials');
      mkdirSync(materialsDir, { recursive: true });
      const store = new ExperienceStore(join(dir, 'memory.sqlite'));
      cleanups.push(() => store.close());
      const sentWakes: Array<{ sessionID: string; messageID?: string; text: string }> = [];
      let parentTitle = '';
      const client = {
        track: vi.fn(),
        session: {
          abort: vi.fn(async () => ({ data: true })),
          promptAsync: vi.fn(async (input: { sessionID: string; messageID?: string; parts: Array<{ text: string }> }) => {
            sentWakes.push({ sessionID: input.sessionID, messageID: input.messageID, text: input.parts[0]!.text });
            return { data: { id: input.messageID ?? 'msg_wake' } };
          }),
          messages: vi.fn(async () => ({ data: [{ info: { id: 'p-a1', role: 'assistant', time: { created: 1 } },
            parts: [{ type: 'tool', callID: 'c1', tool: 'subagent', state: { status: 'running', input: { description: parentTitle } } }] }] })),
          get: vi.fn(async () => ({ data: { id: 'child-1', parentID: 'root', agent: 'domain-solver', title: parentTitle } }))
        }
      };
      const svc = new ControlService({
        runId: 'run-l2-wake', client: client as never, experienceStore: store,
        budget: { maxModelCalls: 20, maxToolJobs: 4, maxObservableTokens: 200_000,
          modelRequestTimeoutMs: 10_000, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 0, maxChildReliabilityStops: 2 },
        expiresAt: Date.now() + 600_000, workdir: join(dir, 'opencode'), skillRoot: join(dir, 'skills'),
        challenges: [{ id: 'ch1', title: null, target: null, reachability: null, materials: [], materialsDir }] as never
      });
      cleanups.push(() => svc.stopAll('cleanup'));
      svc.bindRoot('root');
      await svc.handle('root', 'tool.execute', { tool: 'challenge.assign', callID: 'c0', messageID: 'm0', args: { role: 'domain-solver', challenge: 'ch1' } });
      const disp = await svc.handle('root', 'tool.before', { tool: 'subagent', callID: 'c1', args: { agent: 'domain-solver', description: 'work', prompt: 'go' } }) as { taskDescription: string };
      parentTitle = disp.taskDescription;
      const ref = /\[ctf:([a-f0-9-]+)\]/.exec(disp.taskDescription)![1]!;
      await svc.handle('root', 'tool.after', { tool: 'subagent', callID: 'c1', metadata: { sessionID: 'child-1' }, output: 'started' });
      await svc.handle('child-1', 'chat.message', { agent: 'domain-solver', messageID: 'u-child', parts: [{ type: 'text', text: 'go' }] });
      await svc.isolateChildReliabilityStop('child-1', 'model_stream_stalled');
      expect(sentWakes).toHaveLength(1);
      return { svc, ref, wake: sentWakes[0]! };
    };

    // Case A: First notice after localStop is state="completed" -> MUST be rejected
    const firstCompleted = await setupIsolated();
    const badFirst = backgroundResult({ sessionID: 'child-1', state: 'completed', description: `[ctf:${firstCompleted.ref}]`, body: 'done' });
    await expect(firstCompleted.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_bad_first',
      parts: [{ type: 'text', synthetic: true, text: badFirst }] })).rejects.toThrow('duplicate completion');
    expect(firstCompleted.svc.audit.filter(a => a.op === 'task.result' && (a.detail as { ref?: string } | undefined)?.ref === firstCompleted.ref)).toHaveLength(0);

    // Case B: Native interrupted first, host wake second -> paired cleanly, single task.result & task.delivered, 3rd/completed rejected
    const nativeFirst = await setupIsolated();
    const nativeNotice = backgroundResult({ sessionID: 'child-1', state: 'interrupted', description: `[ctf:${nativeFirst.ref}]`, body: 'Subagent interrupted' });
    const nb1 = await nativeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_native_1', parts: [{ type: 'text', synthetic: true, text: nativeNotice }] }) as { completionDisplays?: unknown[] };
    expect(nb1?.completionDisplays).toHaveLength(1);
    const nb2 = await nativeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: nativeFirst.wake.messageID!, parts: [{ type: 'text', synthetic: true, text: nativeFirst.wake.text }] }) as { completionDisplays?: unknown[] };
    expect(nb2?.completionDisplays ?? []).toHaveLength(0);
    // Companion replay is idempotent
    const nb2Replay = await nativeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: nativeFirst.wake.messageID!, parts: [{ type: 'text', synthetic: true, text: nativeFirst.wake.text }] }) as { completionDisplays?: unknown[] };
    expect(nb2Replay?.completionDisplays ?? []).toHaveLength(0);
    await nativeFirst.svc.handle('root', 'model.call', { agent: 'coordinator', requestMessageIDs: ['msg_native_1', nativeFirst.wake.messageID!], contextDeliveries: [] });
    expect(nativeFirst.svc.audit.filter(a => a.op === 'task.result' && (a.detail as { ref?: string } | undefined)?.ref === nativeFirst.ref)).toHaveLength(1);
    expect(nativeFirst.svc.audit.filter(a => a.op === 'task.delivered' && (a.detail as { ref?: string } | undefined)?.ref === nativeFirst.ref)).toHaveLength(1);
    expect(nativeFirst.svc.audit.filter(a => a.op === 'task.completion.ignored')).toHaveLength(0);
    await expect(nativeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_third',
      parts: [{ type: 'text', synthetic: true, text: backgroundResult({ sessionID: 'child-1', state: 'error', description: `[ctf:${nativeFirst.ref}]`, body: 'third' }) }] })).rejects.toThrow('duplicate completion');

    // Case C: Host wake first, native interrupted second -> paired cleanly, single task.result & task.delivered, 3rd/completed rejected
    const wakeFirst = await setupIsolated();
    const wb1 = await wakeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: wakeFirst.wake.messageID!, parts: [{ type: 'text', synthetic: true, text: wakeFirst.wake.text }] }) as { completionDisplays?: unknown[] };
    expect(wb1?.completionDisplays).toHaveLength(1);
    const wb2 = await wakeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_native_2',
      parts: [{ type: 'text', synthetic: true, text: backgroundResult({ sessionID: 'child-1', state: 'interrupted', description: `[ctf:${wakeFirst.ref}]`, body: 'Subagent interrupted' }) }] }) as { completionDisplays?: unknown[] };
    expect(wb2?.completionDisplays ?? []).toHaveLength(0);
    await wakeFirst.svc.handle('root', 'model.call', { agent: 'coordinator', requestMessageIDs: [wakeFirst.wake.messageID!, 'msg_native_2'], contextDeliveries: [] });
    expect(wakeFirst.svc.audit.filter(a => a.op === 'task.result' && (a.detail as { ref?: string } | undefined)?.ref === wakeFirst.ref)).toHaveLength(1);
    expect(wakeFirst.svc.audit.filter(a => a.op === 'task.delivered' && (a.detail as { ref?: string } | undefined)?.ref === wakeFirst.ref)).toHaveLength(1);
    expect(wakeFirst.svc.audit.filter(a => a.op === 'task.completion.ignored')).toHaveLength(0);
    await expect(wakeFirst.svc.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'msg_done_late',
      parts: [{ type: 'text', synthetic: true, text: backgroundResult({ sessionID: 'child-1', state: 'completed', description: `[ctf:${wakeFirst.ref}]`, body: 'done' }) }] })).rejects.toThrow('duplicate completion');
  });
});
