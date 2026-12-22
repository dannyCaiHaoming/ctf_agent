import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_ADAPTERS, EXTERNAL_TOP_LEVEL_KEYS, PROVIDER_TIMER_MAX_MS, RESERVED_KEYS, applyModelReliabilityToConfig,
  assertV2ConfigStrict, formatModelRef, isModelAllowedByConfig, isProviderAllowedByPolicies, isProviderTimer, loadOpenCodeConfig,
  lookupDeclaredModel, ownEntry, parseModelRef, scanExternalDocument, toV2ServerConfig, translateExternalConfig, type V2Config
} from '../../packages/opencode-bridge/src/v2-config.js';
import {
  PaginationError, extractTextContent, normalizeV2Error, normalizeV2Messages, paginateAll, wrapV2Client,
  type RawOpenCodeClient
} from '../../packages/opencode-bridge/src/v2-client.js';
import { learningServerConfig, modelOutputLimit, learnEpisodes } from '../../apps/launcher/src/episode-learning.js';
import { configDigest, mergeAgentOptions } from '../../apps/launcher/src/launch.js';
import { classifyRootResult } from '../../apps/launcher/src/root-result.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import {
  createPluginHarness, hostPluginOptions, readProductConfig, settle, type PluginHarness
} from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { deferred } from './helpers/async-utils.js';

// OpenCode v2 config and client (V17-P5a): V15 groups 1-5, 12 and the config/client cases of group 13. Synthetic data only.
const startMock = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: startMock.start }));

const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const MODEL = { providerID: 'p', id: 'm' };

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); vi.useRealTimers(); } });
const tempDir = (prefix: string) => temp.tempDir(prefix);
beforeEach(() => { startMock.start.mockReset(); });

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
      interrupt: fn('session.interrupt', () => ({ interrupted: true })),
      compact: fn('session.compact', (input: any) => ({ id: input.id, sessionID: input.sessionID, type: 'compaction', time: { created: 1 }, payload: {}, delivery: input.delivery ?? 'steer' }))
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

describe('V18 WP-P5a: session.compact thin wrapper (bridge contract only)', () => {
  const compaction = (id: string, sessionID = 's1') => ({ id, sessionID, type: 'compaction', time: { created: 1 }, payload: {}, delivery: 'steer' });

  it('forwards the public SessionCompactInput with one fixed id and the caller signal, and returns the SessionInboxCompaction', async () => {
    const fake = rawClient();
    const client = wrapV2Client(fake.raw, '/dir');
    const controller = new AbortController();
    const fixed = await client.session.compact({ sessionID: 's1', id: 'msg_compact', delivery: 'queue' }, { signal: controller.signal });
    expect(fixed.data).toEqual({ state: 'enqueued', id: 'msg_compact', confirmedBy: 'reply',
      compaction: { id: 'msg_compact', sessionID: 's1', type: 'compaction', time: { created: 1 }, payload: {}, delivery: 'queue' } });
    expect(fake.calls('session.compact')[0]).toEqual([{ sessionID: 's1', id: 'msg_compact', delivery: 'queue' }, { signal: controller.signal }]);
    const generated = await client.session.compact({ sessionID: 's1' });
    expect(generated.data.id).toMatch(/^msg_/);
    expect(fake.calls('session.compact')[1]).toEqual([{ sessionID: 's1', id: generated.data.id }, undefined]);
    await expect(client.session.compact({ sessionID: 's1', id: 'bad-id' })).rejects.toThrow(/id must start with msg_/);
    await expect(client.session.compact({ sessionID: '' })).rejects.toThrow(/sessionID is required/);
    await expect(client.session.compact({ sessionID: 's1', delivery: 'later' as any })).rejects.toThrow(/delivery must be steer or queue/);
    expect(fake.calls('session.compact')).toHaveLength(2);
    // Nothing else is called on success, and existing operations keep their own shapes.
    expect(fake.calls('session.inbox.list')).toHaveLength(0);
    expect(fake.calls('session.prompt')).toHaveLength(0);
  });

  it('serializes with promptAsync in the same per-session queue and leaves other sessions independent', async () => {
    const order: string[] = [];
    const gate = deferred();
    const fake = rawClient({
      'session.prompt': async (input: any) => { order.push(`prompt-start:${input.id}`); await gate.promise; order.push(`prompt-end:${input.id}`); return {}; },
      'session.compact': async (input: any) => { order.push(`compact:${input.sessionID}:${input.id}`); return compaction(input.id, input.sessionID); }
    });
    const client = wrapV2Client(fake.raw, '/dir');
    const prompt = client.session.promptAsync({ sessionID: 's1', messageID: 'msg_p', parts: [{ type: 'text', text: 'go' }] });
    const compact = client.session.compact({ sessionID: 's1', id: 'msg_c' });
    const other = client.session.compact({ sessionID: 's2', id: 'msg_o' });
    await settle();
    expect(order).toEqual(['prompt-start:msg_p', 'compact:s2:msg_o']);
    gate.resolve();
    await prompt;
    expect((await compact).data.state).toBe('enqueued');
    expect((await other).data.state).toBe('enqueued');
    expect(order).toEqual(['prompt-start:msg_p', 'compact:s2:msg_o', 'prompt-end:msg_p', 'compact:s1:msg_c']);
  });

  it('a pre-aborted signal sends nothing; an abort or timeout mid-request stays unknown without a status read or a second enqueue', async () => {
    const fake = rawClient({ 'session.compact': async (_input: any, opts: any) => { opts?.signal?.throwIfAborted(); throw new Error('unreachable'); } });
    const client = wrapV2Client(fake.raw, '/dir');
    const aborted = new AbortController(); aborted.abort();
    expect((await client.session.compact({ sessionID: 's1', id: 'msg_a' }, { signal: aborted.signal })).data).toEqual({ state: 'not_sent', id: 'msg_a', reason: 'aborted' });
    expect(fake.calls('session.compact')).toHaveLength(0);

    const slow = rawClient({ 'session.compact': (_input: any, opts: any) =>
      new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true })) });
    const slowClient = wrapV2Client(slow.raw, '/dir');
    const timeout = new AbortController();
    const result = slowClient.session.compact({ sessionID: 's1', id: 'msg_t' }, { signal: timeout.signal });
    await settle();
    timeout.abort(new DOMException('timed out', 'TimeoutError'));
    expect((await result).data).toEqual({ state: 'unknown', id: 'msg_t', reason: 'aborted' });
    expect(slow.calls('session.compact')).toHaveLength(1);
    expect(slow.calls('session.inbox.list')).toHaveLength(0);
  });

  it('a failed request checks the inbox once for the same id: a hit confirms, a miss, a foreign entry or a failed check stays unknown', async () => {
    let inbox: unknown = [];
    let inboxFails = false;
    const fake = rawClient({
      'session.compact': () => { throw new Error('lost response'); },
      'session.inbox.list': () => { if (inboxFails) throw new Error('inbox down'); return inbox; }
    });
    const client = wrapV2Client(fake.raw, '/dir');
    const controller = new AbortController();
    inbox = [{ id: 'msg_x', type: 'user' }, compaction('msg_other'), compaction('msg_r')];
    expect((await client.session.compact({ sessionID: 's1', id: 'msg_r' }, { signal: controller.signal })).data)
      .toEqual({ state: 'enqueued', id: 'msg_r', compaction: compaction('msg_r'), confirmedBy: 'inbox' });
    expect(fake.calls('session.inbox.list')[0]).toEqual([{ sessionID: 's1' }, { signal: controller.signal }]);
    inbox = [compaction('msg_other'), { id: 'msg_m', type: 'user' }];
    expect((await client.session.compact({ sessionID: 's1', id: 'msg_m' })).data).toEqual({ state: 'unknown', id: 'msg_m', reason: 'error' });
    inbox = { not: 'an array' };
    expect((await client.session.compact({ sessionID: 's1', id: 'msg_n' })).data).toEqual({ state: 'unknown', id: 'msg_n', reason: 'error' });
    inboxFails = true;
    expect((await client.session.compact({ sessionID: 's1', id: 'msg_f' })).data).toEqual({ state: 'unknown', id: 'msg_f', reason: 'error' });
    // One enqueue attempt per call, never a retry.
    expect(fake.calls('session.compact').map(c => c[0].id)).toEqual(['msg_r', 'msg_m', 'msg_n', 'msg_f']);
    expect(fake.calls('session.inbox.list')).toHaveLength(4);
  });

  it.each([
    ['null', null], ['wrong id', { id: 'msg_else', type: 'compaction' }], ['wrong type', { id: 'msg_w', type: 'user' }],
    ['foreign session', { id: 'msg_w', sessionID: 's9', type: 'compaction' }], ['array', []]
  ])('a malformed reply (%s) is unknown and is not re-enqueued', async (_name, reply) => {
    const fake = rawClient({ 'session.compact': () => reply });
    const client = wrapV2Client(fake.raw, '/dir');
    expect((await client.session.compact({ sessionID: 's1', id: 'msg_w' })).data).toEqual({ state: 'unknown', id: 'msg_w', reason: 'malformed_reply' });
    expect(fake.calls('session.compact')).toHaveLength(1);
    expect(fake.calls('session.inbox.list')).toHaveLength(0);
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
    temp.register(() => store.close());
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
    temp.register(() => store.close());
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

// -----------------------------------------------------------------------------------------------------------------
// 13. L2 runtime regressions (config and client)
// -----------------------------------------------------------------------------------------------------------------

describe('V15 Group 13: L2-uncovered v2.5.1 runtime regressions', () => {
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
});

// -----------------------------------------------------------------------------------------------------------------
// V19-A3: bridge-computed execution segment and trigger kind
// -----------------------------------------------------------------------------------------------------------------

describe('V19-A3 bridge execution segments and trigger kinds', () => {
  const idle = (id: string, outcome: string, created: number, extra: Record<string, unknown> = {}) => ({ id, type: 'idle', outcome, time: { created }, ...extra });
  const facts = (messages: ReturnType<typeof normalizeV2Messages>) => messages.map(m => [m.info.id, m.info.executionSegment, m.info.triggerKind, m.info.role === 'assistant' ? m.info.parentID : '-']);

  it('T01 numbers segments from 0, tags user/synthetic triggers only, and keeps parents and message count', () => {
    const raw = [user('u1', 'go', 1), synthetic('s1', 'notice', 2), assistant('a1', { time: { created: 3, completed: 4 } }),
      idle('i1', 'succeeded', 5), user('u2', 'again', 6), assistant('a2', { time: { created: 7, completed: 8 } })];
    const out = normalizeV2Messages('s', raw);
    expect(out).toHaveLength(5);
    expect(facts(out)).toEqual([['u1', 0, 'user', '-'], ['s1', 0, 'synthetic', '-'], ['a1', 0, undefined, 's1'], ['u2', 1, 'user', '-'], ['a2', 1, undefined, 'u2']]);
    for (const m of out.filter(m => m.info.role === 'assistant')) expect(m.info).not.toHaveProperty('triggerKind');
    expect(out[1]!.parts).toEqual([{ type: 'text', synthetic: true, text: 'notice' }]);
  });

  it('T02 failed/interrupted idle fills or synthesizes in the segment it closes; R2-02 facts are unchanged', () => {
    const out = normalizeV2Messages('s', [
      user('u1', 'go', 1), { id: 'a1', type: 'assistant', error: { type: 'provider', status: 503 }, time: { created: 10 }, content: [] }, idle('i1', 'failed', 20),
      user('u2', 'go', 30), idle('i2', 'interrupted', 40),
      synthetic('s3', 'n', 50), idle('i3', 'failed', 60, { error: { type: 'provider', status: 502, message: 'bad' } }),
      user('u4', 'go', 70)
    ]);
    expect(facts(out)).toEqual([['u1', 0, 'user', '-'], ['a1', 0, undefined, 'u1'], ['u2', 1, 'user', '-'], ['i2', 1, undefined, 'u2'],
      ['s3', 2, 'synthetic', '-'], ['i3', 2, undefined, 's3'], ['u4', 3, 'user', '-']]);
    expect(out[1]!.info).toMatchObject({ time: { created: 10, completed: 20 }, completedFromIdle: true });
    expect(out[3]!.info).toMatchObject({ sourceKind: 'idle', finish: 'error', error: { name: 'MessageAbortedError' }, time: { created: 40, completed: 40 } });
    expect(out[5]!.info).toMatchObject({ sourceKind: 'idle', error: { name: 'APIError', data: { statusCode: 502 } } });
    expect(out[5]!.info).not.toHaveProperty('triggerKind');
  });

  it('T03 consecutive idles never reuse a segment number and session.messages normalizes all pages once', async () => {
    const pages = [
      [user('u1', 'go', 1), assistant('a1', { time: { created: 2, completed: 3 } }), idle('i1', 'succeeded', 4), idle('i2', 'succeeded', 5), synthetic('s1', 'n', 6)],
      [assistant('a2', { time: { created: 7, completed: 8 } }), idle('i3', 'succeeded', 9)],
      [user('u3', 'go', 10)]
    ];
    const fake = rawClient();
    let page = 0;
    fake.raw.message.list = vi.fn(async () => {
      const data = pages[page]!; page++;
      return { data, cursor: page < pages.length ? { next: `p${page}` } : {} };
    }) as never;
    const listed = await wrapV2Client(fake.raw, '/dir').session.messages({ sessionID: 's' });
    const expected = [['u1', 0, 'user', '-'], ['a1', 0, undefined, 'u1'], ['s1', 2, 'synthetic', '-'], ['a2', 2, undefined, 's1'], ['u3', 3, 'user', '-']];
    expect(facts(listed.data)).toEqual(expected);
    expect(listed.data).toEqual(normalizeV2Messages('s', pages.flat()));
    // A per-page normalization would restart at 0 and lose the pending trigger across the page boundary.
    expect(normalizeV2Messages('s', pages[1]!)[0]!.info).toMatchObject({ executionSegment: 0, parentID: undefined });
  });

  it('T04 without the two new fields the projection equals the pre-V19 sample exactly', () => {
    const raw = [
      user('u1', 'hello', 1), synthetic('s1', 'notice', 2),
      assistant('a1', { time: { created: 3, completed: 4 }, tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [{ type: 'text', text: 'hi' }, { type: 'tool', id: 't1', name: 'read', executed: false, state: { status: 'completed', input: { p: 1 }, content: [{ type: 'text', text: 'out' }] } }] }),
      idle('i1', 'succeeded', 5), user('u2', 'again', 6),
      { id: 'a2', type: 'assistant', agent: 'coordinator', error: { type: 'provider', status: 503, message: 'x' }, time: { created: 7 }, content: [] },
      idle('i2', 'failed', 9), synthetic('s3', 'late', 10), idle('i3', 'interrupted', 11)
    ];
    const legacy = normalizeV2Messages('s', raw).map(m => {
      const { executionSegment: _segment, triggerKind: _kind, ...info } = m.info;
      return { info, parts: m.parts };
    });
    expect(legacy).toStrictEqual([
      { info: { id: 'u1', sessionID: 's', role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: 'hello' }] },
      { info: { id: 's1', sessionID: 's', role: 'user', time: { created: 2 } }, parts: [{ type: 'text', synthetic: true, text: 'notice' }] },
      { info: { id: 'a1', sessionID: 's', role: 'assistant', parentID: 's1', agent: 'coordinator', finish: 'stop', error: undefined,
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 3, completed: 4 } },
      parts: [{ type: 'text', text: 'hi' }, { type: 'tool', id: 't1', callID: 't1', sessionID: 's', messageID: 'a1', tool: 'read', metadata: { providerExecuted: false },
        state: { status: 'completed', input: { p: 1 }, metadata: {}, output: 'out' } }] },
      { info: { id: 'u2', sessionID: 's', role: 'user', time: { created: 6 } }, parts: [{ type: 'text', text: 'again' }] },
      { info: { id: 'a2', sessionID: 's', role: 'assistant', parentID: 'u2', agent: 'coordinator', finish: undefined,
        error: { name: 'APIError', data: { message: 'x', statusCode: 503, type: 'provider' } }, time: { created: 7, completed: 9 }, completedFromIdle: true }, parts: [] },
      { info: { id: 's3', sessionID: 's', role: 'user', time: { created: 10 } }, parts: [{ type: 'text', synthetic: true, text: 'late' }] },
      { info: { id: 'i3', sessionID: 's', role: 'assistant', parentID: 's3', finish: 'error', sourceKind: 'idle',
        error: { name: 'MessageAbortedError', data: { message: 'interrupted', type: 'aborted' } }, time: { created: 11, completed: 11 } }, parts: [] }
    ]);
  });

  it('never copies executionSegment or triggerKind from a raw message', () => {
    const out = normalizeV2Messages('s', [
      { ...user('u1', 'go', 1), executionSegment: 7, triggerKind: 'synthetic' },
      { ...synthetic('s1', 'n', 2), executionSegment: -1, triggerKind: 'user' },
      assistant('a1', { time: { created: 3, completed: 4 }, executionSegment: 9, triggerKind: 'user' })
    ]);
    expect(facts(out)).toEqual([['u1', 0, 'user', '-'], ['s1', 0, 'synthetic', '-'], ['a1', 0, undefined, 's1']]);
    expect(out[2]!.info).not.toHaveProperty('triggerKind');
  });
});
