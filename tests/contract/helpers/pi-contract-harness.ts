/**
 * Pi-only static contract helpers replacing the deleted OpenCode v2 plugin harness: tool schemas and checks come from
 * `apps/pi-extension` (the same table the Pi extension registers), product role helpers read `product/pi/pi.json`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { managedArguments, managedToolId, managedToolRule } from '../../../apps/pi-extension/src/index.js';

export { managedToolId };

/** Lets queued observation RPCs (per-session promise chains, `void` reports) settle. */
export const settle = async (rounds = 5) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

const toToolName = (tool: string) => {
  const name = tool.startsWith('ctf_') ? undefined : (managedToolRule(tool) ? tool : undefined);
  if (name) return name;
  return tool.startsWith('ctf_') ? tool.replace(/^ctf_/, '').replaceAll('_', '.') : undefined;
};
const schemaOfRule = (tool: string) => {
  const name = toToolName(tool);
  const rule = name ? managedToolRule(name) : undefined;
  if (!rule) throw new Error(`unknown managed tool ${tool}`);
  return rule.schema as any;
};

/** Sorted argument keys of one managed tool schema (the registered TypeBox object). */
export function schemaKeys(tool: string): string[] {
  return Object.keys(schemaOfRule(tool).properties ?? {}).sort();
}
/** Required (non-optional) argument keys of one managed tool schema. */
export function requiredKeys(tool: string): string[] {
  return [...(schemaOfRule(tool).required ?? [])].map(String).sort();
}
/**
 * Object schema at `path` inside one managed tool schema: a key descends into that property, `[]` into an array
 * element, a number into that union member. Returns declared keys (sorted), required keys and whether unknown keys are kept.
 */
export function nestedShape(tool: string, path: Array<string | number>): { keys: string[]; required: string[]; keepsUnknown: boolean } {
  let node: any = schemaOfRule(tool);
  for (const step of path) {
    if (!node) break;
    if (step === '[]') node = node.items;
    else if (typeof step === 'number') node = node.anyOf?.[step];
    else node = node.properties?.[step];
  }
  if (!node || node.type !== 'object' || !node.properties) throw new Error(`no object at ${tool} ${path.join('.')}`);
  return { keys: Object.keys(node.properties).sort(), required: [...(node.required ?? [])].sort(), keepsUnknown: node.additionalProperties !== false };
}
/** Validates raw arguments with the same strict raw check Pi calls through `prepareArguments`; throws on violation. */
export function decodeArgs(tool: string, input: unknown): unknown {
  const name = toToolName(tool);
  if (!name) throw new Error(`unknown managed tool ${tool}`);
  return managedArguments(name)(input);
}
/** Parse view of one managed tool schema (`parse` throws, `safeParse` reports) for argument-matrix tests. */
export function parserOf(tool: string) {
  return {
    parse: (value: unknown) => decodeArgs(tool, value),
    safeParse: (value: unknown): { success: true; data: unknown } | { success: false; error: unknown } => {
      try { return { success: true, data: decodeArgs(tool, value) }; } catch (error) { return { success: false, error }; }
    }
  };
}
/** Shorthand: whether raw arguments satisfy the managed tool's strict rule. */
export const acceptsArgs = (tool: string, input: unknown) => { try { decodeArgs(tool, input); return true; } catch { return false; } };
/** Pre-validated parser for one tool (the Pi extension validates with the same rule before any RPC). */
export const schemaOf = (tool: string) => parserOf(tool);

// ---------------------------------------------------------------------------------------------------------------
// product/pi/pi.json role helpers
// ---------------------------------------------------------------------------------------------------------------

export const PRODUCT_PI_JSON = join(process.cwd(), 'product', 'pi', 'pi.json');
export interface ProductRole { disabled?: boolean; allowedTools: string[]; [key: string]: unknown }
export interface ProductConfig { roles: Record<string, ProductRole>; [key: string]: unknown }

export function readProductConfig(path = PRODUCT_PI_JSON): ProductConfig {
  const document = JSON.parse(readFileSync(path, 'utf8')) as { roles?: Record<string, ProductRole> };
  if (!document.roles || typeof document.roles !== 'object') throw new Error(`product config ${path} has no roles`);
  return document as ProductConfig;
}
/** Effective permission of one Pi product role: listed tools are allowed, every other action is denied. */
export function agentPermission(config: ProductConfig, agent: string, action: string): 'allow' | 'deny' {
  return config.roles[agent]?.allowedTools?.includes(action) ? 'allow' : 'deny';
}
/** Actions one agent explicitly allows (wildcards are not part of the Pi product shape). */
export function agentAllowedActions(config: ProductConfig, agent: string): string[] {
  return [...new Set(config.roles[agent]?.allowedTools ?? [])].sort();
}
export const agentDisabled = (config: ProductConfig, agent: string) => config.roles[agent]?.disabled === true;
/** Managed tool ids (`ctf_*`) one agent may call. */
export const agentManagedTools = (config: ProductConfig, agent: string) =>
  agentAllowedActions(config, agent).filter(action => action.startsWith('ctf_'));
