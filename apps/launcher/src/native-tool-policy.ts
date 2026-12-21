import { isDeepStrictEqual } from 'node:util';
import { ControlDenied } from './control-denial.js';
import { ROLES, type Role } from './control-roles.js';

/** C design section 5: only the coordinator dispatches, and it may dispatch every other role. */
export const DISPATCH: Partial<Record<Role, readonly Role[]>> = { coordinator: ROLES.filter(role => role !== 'coordinator') };
/**
 * Native capability table (managed tools are checked separately, so every other tool is denied). V15: `subagent` is the
 * OpenCode v2 dispatch tool; `task` stays as a transitional, defensive alias with the same single owner.
 */
export const NATIVE_TOOL_ROLES: Record<string, readonly Role[]> = { skill: ROLES, read: ROLES, subagent: ['coordinator'], task: ['coordinator'] };
/** Native dispatch tools: v2 `subagent` (always background) and the transitional v1 `task`. */
export const isDispatchTool = (tool: unknown): tool is 'subagent' | 'task' => tool === 'subagent' || tool === 'task';

/**
 * V15: the single entry for native tool arguments. v2 spellings (`subagent` agent/sessionID, `read` path, `skill` id)
 * and the transitional v1 spellings (`task` subagent_type/task_id, `read` filePath, `skill` name) map to one canonical
 * shape: dispatch `{ subagent_type, task_id, description, prompt, background }`, read `{ filePath }`, skill `{ name }`.
 * Two spellings of one argument with different values refuse; `subagent` is always background.
 */
export function normalizeNativeToolArgs(tool: string, raw: unknown): Record<string, unknown> {
  const args: Record<string, unknown> = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
  const pick = (canonical: string, alias: string): unknown => {
    const a = args[canonical], b = args[alias];
    if (a !== undefined && b !== undefined && !isDeepStrictEqual(a, b)) throw new ControlDenied('native arguments', `${alias} and ${canonical} disagree`);
    delete args[canonical]; delete args[alias];
    return a !== undefined ? a : b;
  };
  const put = (key: string, value: unknown) => { if (value !== undefined) args[key] = value; };
  if (isDispatchTool(tool)) {
    put('subagent_type', pick('subagent_type', 'agent'));
    put('task_id', pick('task_id', 'sessionID'));
    if (tool === 'subagent') {
      if (args.background !== undefined && args.background !== true) throw new ControlDenied('dispatch', 'subagent always runs in the background');
      args.background = true;
    }
  } else if (tool === 'read') put('filePath', pick('filePath', 'path'));
  else if (tool === 'skill') put('name', pick('name', 'id'));
  return args;
}
/** Model-visible dispatch wording for `subagent`: its arguments are `agent` and `sessionID`, not the v1 names. */
const SUBAGENT_WORDING: ReadonlyArray<readonly [RegExp, string]> = [[/\bsubagent_type\b/g, 'agent'], [/\btask_id\b/g, 'sessionID'],
  [/\btask must include\b/g, 'subagent must include'], [/\bdispatch a new task\b/g, 'dispatch a new subagent']];
/** Model-visible dispatch denials of `subagent` name its own arguments (`agent`, `sessionID`); codes and audit stay unchanged. */
export function subagentWording(error: unknown): unknown {
  if (!(error instanceof ControlDenied) || error.auditMessage !== 'denied: dispatch' || !error.message.startsWith('denied: dispatch: ')) return error;
  let text = error.message.slice('denied: dispatch: '.length);
  for (const [pattern, replacement] of SUBAGENT_WORDING) text = text.replace(pattern, replacement);
  return text === error.message.slice('denied: dispatch: '.length) ? error : new ControlDenied('dispatch', text);
}
