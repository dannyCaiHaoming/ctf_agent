import type { Schema } from 'effect';
import { Plugin } from '@opencode/plugin';
import { createCtfAgentController } from './controller.js';
import type { CompactionEvent, ContextEvent, CTFPluginOptions, EngineEvent, PromptEvent, RetryEvent, ToolAfterEvent, ToolBeforeEvent } from './types.js';

/**
 * V15 §3.3: the host foundation plugin for OpenCode v2.5.1. It decides nothing: it forwards to the authenticated
 * loopback control service and obeys. Any transport failure, malformed reply or silence is a denial.
 * Only `@opencode/plugin`, `effect` and Node built-ins are imported.
 */

export type { CanonicalMessage, CompactionEvent, ContextEvent, ControllerDeps, CTFPluginOptions, EngineEvent, ManagedTool, ModelRefView, PromptEvent, RequestMessageView, RetryEvent, ToolAfterEvent, ToolBeforeEvent, ToolCallContext, ToolContent } from './types.js';
export { COMPACTION_RETENTION_RULES, createCtfAgentController, managedToolId, type CtfAgentController } from './controller.js';
export { MANAGED_TOOL_DESCRIPTIONS } from './descriptions.js';
export { isSubagentBackgroundResult } from './facts.js';
export { MANAGED_TOOL_NAMES, managedToolSchema, STRICT_TOOLS, strictStruct } from './schemas.js';

export const pluginId = 'ctf-agent-host-foundation';

// -----------------------------------------------------------------------------------------------------------------
// OpenCode v2 plugin module
// -----------------------------------------------------------------------------------------------------------------

async function setup(ctx: Plugin.Context): Promise<Plugin.Cleanup> {
  const controller = createCtfAgentController(ctx.options as unknown as CTFPluginOptions, {
    session: {
      context: input => ctx.session.context(input) as Promise<ReadonlyArray<unknown>>,
      get: input => ctx.session.get(input) as Promise<{ agent?: string }>
    }
  });
  const registrations: Array<{ dispose: () => Promise<void> }> = [];
  const subscription = new AbortController();
  let loop: Promise<void> | undefined;
  try {
    registrations.push(await ctx.tool.transform(editor => {
      for (const tool of controller.tools) {
        editor.add({ name: tool.name, description: tool.description, input: tool.input as Schema.Codec<unknown, unknown>,
          execute: (input: unknown, context: { sessionID: string; messageID: string; id: string; signal: AbortSignal }) => controller.tools.find(t => t.name === tool.name)!.execute(input, {
            sessionID: context.sessionID, messageID: context.messageID, id: context.id, signal: context.signal }) });
      }
    }));
    registrations.push(await ctx.tool.hook('execute.before', ev => controller.onToolBefore(ev as ToolBeforeEvent)));
    registrations.push(await ctx.tool.hook('execute.after', ev => controller.onToolAfter(ev as ToolAfterEvent)));
    registrations.push(await ctx.session.hook('prompt', ev => controller.onPrompt(ev as PromptEvent)));
    registrations.push(await ctx.session.hook('context', ev => controller.onContext(ev as ContextEvent)));
    registrations.push(await ctx.session.hook('compaction', ev => controller.onCompaction(ev as CompactionEvent)));
    registrations.push(await ctx.session.hook('retry', ev => controller.onRetry(ev as RetryEvent)));
    registrations.push(await ctx.session.hook('title', () => controller.onTitle()));
    registrations.push(await ctx.session.hook('generate', () => controller.onGenerate()));
    const events = ctx.event.subscribe({ signal: subscription.signal });
    loop = (async () => {
      try { for await (const event of events) await controller.onEvent(event as EngineEvent).catch(() => undefined); }
      catch { /* stream ended or aborted; observation never blocks the engine */ }
    })();
  } catch (error) {
    subscription.abort();
    await Promise.allSettled(registrations.map(r => r.dispose()));
    controller.dispose();
    throw error;
  }
  return async () => {
    subscription.abort();
    await loop;
    await Promise.allSettled(registrations.map(r => r.dispose()));
    controller.dispose();
  };
}

export const pluginModule = Plugin.define({ id: pluginId, setup });
export default pluginModule;
