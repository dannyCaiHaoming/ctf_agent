import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Schema } from 'effect';
import { vi } from 'vitest';
import {
  createCtfAgentController, managedToolId, managedToolSchema, MANAGED_TOOL_NAMES,
  type CanonicalMessage, type ContextEvent, type CTFPluginOptions, type EngineEvent, type ManagedTool, type ModelRefView,
  type RequestMessageView, type ToolAfterEvent, type ToolContent
} from '../../../apps/opencode-plugin/src/index.js';

/**
 * V15 contract-test harness over the native v2 plugin controller (`createCtfAgentController`). It drives the same
 * functions the OpenCode v2.5.1 hooks call (`execute.before`/`execute.after`, `prompt`, `context`, `retry`,
 * `compaction`, event subscription) with v2-shaped events; no v1 hook shim exists in production or here.
 */

export const CONTROL_URL = 'http://127.0.0.1:12345';
export const CONTROL_TOKEN = 'x'.repeat(40);
export const DEFAULT_MODEL: ModelRefView = { providerID: 'stub', id: 'scripted' };
export const DEFAULT_MESSAGE_ID = 'msg-1';

type JsonObject = Record<string, unknown>;
export type ControlCall = { sessionID: string; operation: string; input: any };

/** Text of v2 tool content (text items joined by a newline). */
export const contentText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(p => p && typeof p === 'object' && (p as JsonObject).type === 'text' && typeof (p as JsonObject).text === 'string')
    .map(p => (p as { text: string }).text).join('\n');
};

/** Background completion notice in the v2 engine shape. */
export const backgroundResult = (input: { sessionID: string; state?: string; description?: string; body?: string }) =>
  `<background-result kind="subagent" sessionID="${input.sessionID}" state="${input.state ?? 'completed'}"${input.description !== undefined ? ` description="${input.description}"` : ''}>\n${input.body ?? 'report'}\n</background-result>`;

/** Tool names may be given dotted (`workspace.read`) or as the registered id (`ctf_workspace_read`). */
export const toToolId = (tool: string) => tool.startsWith('ctf_') || !tool.includes('.') ? tool : managedToolId(tool);
const toToolName = (tool: string) => MANAGED_TOOL_NAMES.find(name => managedToolId(name) === tool || name === tool);

/** Sorted argument keys of one managed tool schema. */
export function schemaKeys(tool: string): string[] {
  const name = toToolName(tool);
  const schema = name ? managedToolSchema(name) as unknown as { ast: { propertySignatures: Array<{ name: string }> } } : undefined;
  if (!schema) throw new Error(`unknown managed tool ${tool}`);
  return schema.ast.propertySignatures.map(p => String(p.name)).sort();
}
/** Required (non-optional) argument keys of one managed tool schema. */
export function requiredKeys(tool: string): string[] {
  const name = toToolName(tool);
  const schema = name ? managedToolSchema(name) as unknown as { ast: { propertySignatures: Array<{ name: string; type: { context?: { isOptional?: boolean } } }> } } : undefined;
  if (!schema) throw new Error(`unknown managed tool ${tool}`);
  return schema.ast.propertySignatures.filter(p => p.type.context?.isOptional !== true).map(p => String(p.name)).sort();
}
type AstNode = { _tag: string; propertySignatures?: Array<{ name: PropertyKey; type: AstNode }>; rest?: AstNode[]; types?: AstNode[]; indexSignatures?: unknown[] };
/**
 * Object AST at `path` inside one managed tool schema: a key name descends into that property, `[]` into an array
 * element, a number into that union member. Returns its declared keys (sorted) and whether unknown keys are kept.
 */
export function nestedShape(tool: string, path: Array<string | number>): { keys: string[]; required: string[]; keepsUnknown: boolean } {
  const name = toToolName(tool);
  let node = name ? (managedToolSchema(name) as unknown as { ast: AstNode }).ast : undefined;
  for (const step of path) {
    if (!node) break;
    if (step === '[]') node = node.rest?.[0];
    else if (typeof step === 'number') node = node.types?.[step];
    else node = node.propertySignatures?.find(p => p.name === step)?.type;
  }
  if (!node || node._tag !== 'Objects' || !node.propertySignatures) throw new Error(`no object at ${tool} ${path.join('.')}`);
  const props = node.propertySignatures as Array<{ name: PropertyKey; type: AstNode & { context?: { isOptional?: boolean } } }>;
  return { keys: props.map(p => String(p.name)).sort(), required: props.filter(p => p.type.context?.isOptional !== true).map(p => String(p.name)).sort(),
    keepsUnknown: (node.indexSignatures?.length ?? 0) > 0 };
}
/** Decodes like the engine does before `execute.before`; throws on any schema violation. */
export function decodeArgs(tool: string, input: unknown): unknown {
  const name = toToolName(tool);
  if (!name) throw new Error(`unknown managed tool ${tool}`);
  return Schema.decodeUnknownSync(managedToolSchema(name) as Schema.Codec<unknown, unknown>)(input);
}
/** Parse view of an Effect Schema (`parse` throws, `safeParse` reports) for argument-matrix tests. */
export function parserOf(schema: unknown) {
  const decode = Schema.decodeUnknownSync(schema as Schema.Codec<unknown, unknown>);
  return {
    parse: (value: unknown) => decode(value),
    safeParse: (value: unknown): { success: true; data: unknown } | { success: false; error: unknown } => {
      try { return { success: true, data: decode(value) }; } catch (error) { return { success: false, error }; }
    }
  };
}
export const acceptsArgs = (tool: string, input: unknown) => { try { decodeArgs(tool, input); return true; } catch { return false; } };

/**
 * Scripted loopback control service: every plugin RPC is recorded; `handler` returns a result (wrapped as
 * `{ result }`), a `Response`, or throws (transport failure). Restore with `restore()`.
 */
export function mockControl(handler: (call: ControlCall) => unknown = () => ({})) {
  const calls: ControlCall[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const call = JSON.parse(String(init?.body)) as ControlCall;
    calls.push(call);
    const reply = await handler(call);
    return reply instanceof Response ? reply : new Response(JSON.stringify({ result: reply === undefined ? {} : reply }), { status: 200 });
  });
  return { calls, spy, restore: () => spy.mockRestore(), ops: (operation?: string) => calls.filter(c => operation === undefined || c.operation === operation) };
}
/** Denial reply of the control service (`{ error }`, HTTP 403). */
export const denied = (error: string, status = 403) => new Response(JSON.stringify({ error }), { status });

export interface HarnessOptions extends Partial<CTFPluginOptions> {
  /** Without a session dependency `context` fails closed (no canonical list), like a plugin without `ctx.session`. */
  withoutSession?: boolean;
}

/**
 * One plugin controller plus a scripted canonical session store (`ctx.session.context()` / `ctx.session.get()`).
 * Every operation builds the v2 event the engine would deliver and returns what the engine would observe afterwards.
 */
export function createPluginHarness(options: HarnessOptions = {}) {
  const { withoutSession, ...pluginOptions } = options;
  const canonical = new Map<string, CanonicalMessage[]>();
  const agents = new Map<string, string>();
  const lastCall = new Map<string, string>();
  let contextReads = 0;
  const controller = createCtfAgentController({ controlUrl: CONTROL_URL, controlToken: CONTROL_TOKEN, tools: [], ...pluginOptions }, withoutSession ? {} : {
    session: {
      context: async ({ sessionID }) => { contextReads++; return structuredClone(canonical.get(sessionID) ?? []); },
      get: async ({ sessionID }) => ({ ...(agents.has(sessionID) ? { agent: agents.get(sessionID) } : {}) })
    }
  });
  const toolById = (tool: string): ManagedTool => {
    const id = toToolId(tool);
    const found = controller.tools.find(t => t.id === id);
    if (!found) throw new Error(`tool ${tool} is not registered`);
    return found;
  };
  const canonicalOf = (sessionID: string) => { if (!canonical.has(sessionID)) canonical.set(sessionID, []); return canonical.get(sessionID)!; };
  let clock = 1_000;

  return {
    controller,
    /** Canonical records per session, as `ctx.session.context()` returns them. */
    canonical,
    /** Session agents as `ctx.session.get()` reports them. */
    agents,
    get contextReads() { return contextReads; },
    tools: controller.tools,
    tool: toolById,
    toolIds: () => controller.tools.map(t => t.id).sort(),
    description: (tool: string) => toolById(tool).description,
    /** The registered tool's own input schema (the one the engine decodes with), as a parser. */
    schemaOf: (tool: string) => parserOf(toolById(tool).input),
    /** Appends one canonical record (`user`, `synthetic`, `assistant`, `idle`). */
    record(sessionID: string, message: Partial<CanonicalMessage> & { id: string; type: string }) {
      const list = canonicalOf(sessionID);
      list.push({ time: { created: ++clock }, ...message } as CanonicalMessage);
      return message.id;
    },

    /** `tool.hook('execute.before')`: returns the (possibly host-rewritten) input object. */
    async toolBefore(ev: { sessionID: string; tool: string; callID: string; messageID?: string; input?: unknown; agent?: string }) {
      const input = ev.input === undefined ? {} : ev.input;
      const tool = toToolId(ev.tool);
      await controller.onToolBefore({ tool, sessionID: ev.sessionID, messageID: ev.messageID ?? DEFAULT_MESSAGE_ID, id: ev.callID, input, ...(ev.agent ? { agent: ev.agent } : {}) });
      lastCall.set(`${ev.sessionID}\0${tool}`, ev.callID);
      return input;
    },
    /** The registered tool's `execute(input, toolCtx)`; `callID` defaults to the last approved call of that tool. */
    async executeTool(tool: string, input: unknown, ctx: { sessionID: string; messageID?: string; callID?: string; signal?: AbortSignal }) {
      const id = toToolId(tool);
      const callID = ctx.callID ?? lastCall.get(`${ctx.sessionID}\0${id}`) ?? 'call';
      const result = await toolById(id).execute(input, { sessionID: ctx.sessionID, messageID: ctx.messageID ?? DEFAULT_MESSAGE_ID, id: callID, ...(ctx.signal ? { signal: ctx.signal } : {}) });
      return { content: result.content, output: contentText(result.content) };
    },
    /** `execute.before` then `execute` for one managed call. */
    async run(tool: string, input: unknown, ctx: { sessionID: string; callID: string; messageID?: string; signal?: AbortSignal }) {
      await this.toolBefore({ sessionID: ctx.sessionID, tool, callID: ctx.callID, input, ...(ctx.messageID ? { messageID: ctx.messageID } : {}) });
      return this.executeTool(tool, input, ctx);
    },
    /** `tool.hook('execute.after')` for a completed call; returns the engine-visible result afterwards. */
    async toolAfter(ev: { sessionID: string; tool: string; callID: string; messageID?: string; input?: unknown; output?: string | ToolContent[]; metadata?: JsonObject; resultOutput?: unknown }) {
      const content: ToolContent[] = typeof ev.output === 'string' ? [{ type: 'text', text: ev.output }] : ev.output ?? [];
      const event = { tool: toToolId(ev.tool), sessionID: ev.sessionID, messageID: ev.messageID ?? DEFAULT_MESSAGE_ID, id: ev.callID, input: ev.input ?? {}, status: 'completed' as const,
        result: { content, ...(ev.metadata !== undefined ? { metadata: ev.metadata } : {}), ...(ev.resultOutput !== undefined ? { output: ev.resultOutput } : {}) } } as ToolAfterEvent;
      await controller.onToolAfter(event);
      const result = (event as Extract<ToolAfterEvent, { status: 'completed' }>).result;
      return { result, content: result.content as ToolContent[], output: contentText(result.content), metadata: result.metadata };
    },
    /** `tool.hook('execute.after')` for a failed call. */
    async toolAfterError(ev: { sessionID: string; tool: string; callID: string; messageID?: string; message?: string }) {
      await controller.onToolAfter({ tool: toToolId(ev.tool), sessionID: ev.sessionID, messageID: ev.messageID ?? DEFAULT_MESSAGE_ID, id: ev.callID, input: {}, status: 'error', ...(ev.message !== undefined ? { error: { message: ev.message } } : {}) });
    },
    /** `session.hook('prompt')`: records the canonical user message and returns the prompt text the engine sends. */
    async prompt(ev: { sessionID: string; messageID: string; text?: string; agent?: string; record?: boolean }) {
      if (ev.agent !== undefined && !agents.has(ev.sessionID)) agents.set(ev.sessionID, ev.agent);
      const event = { sessionID: ev.sessionID, messageID: ev.messageID, prompt: { text: ev.text ?? 'dispatch' } };
      await controller.onPrompt(event);
      if (ev.record !== false) this.record(ev.sessionID, { id: ev.messageID, type: 'user', text: ev.text ?? 'dispatch' });
      return event.prompt.text;
    },
    /**
     * `session.hook('context')` before one model request. `messageID`, when given and not already the latest trigger,
     * is recorded as a canonical `user` message first. Returns the event (`options.maxTokens`, rewritten `messages`).
     */
    async context(ev: { sessionID: string; agent?: string; model?: ModelRefView; messageID?: string; messages?: RequestMessageView[]; maxTokens?: number }) {
      if (ev.messageID !== undefined) {
        const list = canonicalOf(ev.sessionID);
        const latest = [...list].reverse().find(m => m.type === 'user' || m.type === 'synthetic');
        if (latest?.id !== ev.messageID) this.record(ev.sessionID, { id: ev.messageID, type: 'user', text: '' });
      }
      const event: ContextEvent = { sessionID: ev.sessionID, agent: ev.agent ?? agents.get(ev.sessionID) ?? 'coordinator', model: ev.model ?? DEFAULT_MODEL,
        messages: ev.messages ?? this.requestMessages(ev.sessionID), options: ev.maxTokens !== undefined ? { maxTokens: ev.maxTokens } : {} };
      await controller.onContext(event);
      return event;
    },
    /** The request history the engine would send for the canonical list (user and synthetic records become `user`). */
    requestMessages(sessionID: string): RequestMessageView[] {
      return (canonical.get(sessionID) ?? []).filter(m => m.type === 'user' || m.type === 'synthetic' || m.type === 'assistant')
        .map(m => ({ role: m.type === 'assistant' ? 'assistant' : 'user', content: m.type === 'assistant' ? [] : [{ type: 'text', text: m.text ?? '' }] }));
    },
    /**
     * A background completion arriving in the session inbox: recorded as a canonical `synthetic` record (it never
     * triggers the `prompt` hook), then delivered through the next `context` hook. Returns that context event.
     */
    async synthetic(ev: { sessionID: string; messageID: string; text: string; agent?: string; model?: ModelRefView; maxTokens?: number }) {
      this.record(ev.sessionID, { id: ev.messageID, type: 'synthetic', text: ev.text });
      return this.context({ sessionID: ev.sessionID, ...(ev.agent ? { agent: ev.agent } : {}), ...(ev.model ? { model: ev.model } : {}), ...(ev.maxTokens !== undefined ? { maxTokens: ev.maxTokens } : {}) });
    },
    /** `session.hook('retry')`. */
    async retry(ev: { sessionID: string; agent?: string; model?: ModelRefView; attempt: number; retry: boolean; error?: { type?: string; message?: string; status?: number } }) {
      await controller.onRetry({ sessionID: ev.sessionID, agent: ev.agent ?? agents.get(ev.sessionID) ?? 'coordinator', model: ev.model ?? DEFAULT_MODEL,
        error: ev.error ?? { type: 'provider', message: 'server error', status: 503 }, attempt: ev.attempt, decision: { retry: ev.retry } });
    },
    /** `session.hook('compaction')`; returns the event (`system`, `options.maxTokens`). */
    async compaction(ev: { sessionID: string; agent?: string; model?: ModelRefView; maxTokens?: number; messages?: RequestMessageView[] }) {
      const event = { sessionID: ev.sessionID, agent: ev.agent ?? 'coordinator', model: ev.model ?? DEFAULT_MODEL, messages: ev.messages ?? [], options: ev.maxTokens !== undefined ? { maxTokens: ev.maxTokens } : {}, system: [] as Array<{ type: 'text'; text: string }> };
      await controller.onCompaction(event);
      return event;
    },
    /** One engine event from `ctx.event.subscribe()`. */
    event(type: string, data: JsonObject, extra: { seq?: number; created?: number } = {}) {
      const event: EngineEvent = { type, data, ...(extra.created !== undefined ? { created: extra.created } : {}), ...(extra.seq !== undefined ? { durable: { seq: extra.seq } } : {}) };
      return controller.onEvent(event);
    },
    dispose: () => controller.dispose()
  };
}
export type PluginHarness = ReturnType<typeof createPluginHarness>;

/** Lets queued observation RPCs (per-session promise chains, `void` reports) settle. */
export const settle = async (rounds = 5) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

// ---------------------------------------------------------------------------------------------------------------
// v2 product/opencode/opencode.json readers
// ---------------------------------------------------------------------------------------------------------------

export interface PermissionRule { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' }
export interface ProductConfig {
  permissions: PermissionRule[];
  agents: Record<string, { disabled?: boolean; permissions?: PermissionRule[]; model?: string; request?: { body?: JsonObject }; [key: string]: unknown }>;
  [key: string]: unknown;
}

export const PRODUCT_OPENCODE_JSON = join(process.cwd(), 'product', 'opencode', 'opencode.json');
export function readProductConfig(path = PRODUCT_OPENCODE_JSON): ProductConfig {
  return JSON.parse(readFileSync(path, 'utf8')) as ProductConfig;
}
const wildcard = (pattern: string, value: string) => pattern === '*' || pattern === value ||
  (pattern.includes('*') && new RegExp(`^${pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(value));
/** OpenCode v2 rule evaluation: the last matching rule wins; no match is `undefined`. */
export function ruleEffect(rules: readonly PermissionRule[] | undefined, action: string, resource = '*'): PermissionRule['effect'] | undefined {
  let effect: PermissionRule['effect'] | undefined;
  for (const rule of rules ?? []) if (wildcard(rule.action, action) && wildcard(rule.resource, resource)) effect = rule.effect;
  return effect;
}
/** Effective permission of one agent: global `permissions`, then the agent's own rules (last match wins). */
export function agentPermission(config: ProductConfig, agent: string, action: string, resource = '*') {
  return ruleEffect([...config.permissions ?? [], ...config.agents?.[agent]?.permissions ?? []], action, resource);
}
/** Actions one agent explicitly allows (its own rules), wildcard rules excluded. */
export function agentAllowedActions(config: ProductConfig, agent: string): string[] {
  const rules = config.agents?.[agent]?.permissions ?? [];
  return [...new Set(rules.filter(r => r.action !== '*').map(r => r.action))].filter(action => agentPermission(config, agent, action) === 'allow').sort();
}
export const agentDisabled = (config: ProductConfig, agent: string) => config.agents?.[agent]?.disabled === true;
/** Managed tool ids (`ctf_*`) one agent may call. */
export const agentManagedTools = (config: ProductConfig, agent: string) => agentAllowedActions(config, agent).filter(a => a.startsWith('ctf_'));

/** Host plugin options (`controlUrl`, `controlToken`, ...) from a strict v2 server config passed to `startManagedOpenCode`. */
export function hostPluginOptions(config: unknown): CTFPluginOptions {
  const plugins = (config as { plugins?: unknown }).plugins;
  const entry = Array.isArray(plugins) ? plugins.find(p => p && typeof p === 'object' && typeof (p as { options?: { controlUrl?: unknown } }).options?.controlUrl === 'string') : undefined;
  if (!entry) throw new Error('host plugin entry missing from config.plugins');
  return (entry as { options: CTFPluginOptions }).options;
}

/** Stubs the plugin's control endpoint so a hand-back fact carries `decisionFacts`, on the notice path and on the sync path. */
export const mockDecisionFacts = (fact: Record<string, unknown>, decisionFacts: unknown) => vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
  const body = JSON.parse(String(init?.body));
  return new Response(JSON.stringify({ result: body.operation === 'chat.message' ? { completionDisplays: [{ ref: 'ref', ...fact, decisionFacts }] } : { syncDisplay: { callID: 'call', ...fact, decisionFacts } } }), { status: 200 });
});

/** Renders one hand-back fact on both paths: the last prompt block and the `task` tool output. */
export async function renderHandBack(fact: Record<string, unknown>, decisionFacts: unknown) {
  const mocked = mockDecisionFacts(fact, decisionFacts);
  try {
    const h = createPluginHarness();
    // The prompt hook appends each fact block after a blank line; the last block is this fact.
    const prompt = (await h.prompt({ sessionID: 'root', messageID: 'notice', text: '' })).split('\n\n').at(-1)!;
    const after = await h.toolAfter({ tool: 'task', sessionID: 'root', callID: 'call', output: 'native', metadata: {} });
    return { prompt, after: after.output };
  } finally { mocked.mockRestore(); }
}
