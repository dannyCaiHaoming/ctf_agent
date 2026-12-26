/**
 * `subagent` 工具：只給 coordinator。派發一律背景執行，透過宿主注入的 `SubagentDispatchPort`；
 * 工具本身不建 session、不讀子代理輸出，身份與派工紀錄由控制面的 `tool.before` 決定。
 */
import type { AgentToolResult, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { isPlainObject, nonEmpty } from './facts.js';
import { obj, opt, strLen, strMin } from './rules.js';
import { strictArguments } from './schemas.js';
import type { SubagentDispatchPort } from './types.js';

export const SUBAGENT_TOOL_NAME = 'subagent';
export const COORDINATOR_AGENT = 'coordinator';

export const subagentRule = obj({ agent: strLen(1, 64), description: strMin(1), prompt: strMin(1), sessionID: opt(strLen(1, 128)) });
export interface SubagentArguments { agent: string; description: string; prompt: string; sessionID?: string }

export async function dispatchSubagent(port: SubagentDispatchPort, parentID: string, callID: string, args: SubagentArguments, signal?: AbortSignal): Promise<AgentToolResult<{ sessionID: string }>> {
  const { agent, description, prompt, sessionID } = args;
  const reply = await port.dispatch({ parentID, callID, agent, description, prompt, ...(sessionID !== undefined ? { sessionID } : {}) }, signal);
  if (!isPlainObject(reply) || !nonEmpty(reply.sessionID)) throw new Error('denied: dispatch reply');
  return {
    content: [{ type: 'text', text: `Background subagent started. sessionID: ${reply.sessionID}. Its result arrives later as a completion notice.` }],
    details: { sessionID: reply.sessionID }
  };
}

export const subagentToolDefinition = (execute: ToolDefinition['execute']): ToolDefinition => ({
  name: SUBAGENT_TOOL_NAME,
  label: SUBAGENT_TOOL_NAME,
  description: 'Dispatch a declared assignment to a subagent in the background, or continue one by passing its sessionID. Returns the sessionID at once; the result arrives later as a completion notice.',
  parameters: subagentRule.schema,
  prepareArguments: strictArguments(subagentRule),
  execute
});
