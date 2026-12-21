import { isValidReportedUsage, validTokens as validUsageTokens } from './model-reliability.js';

export interface SessionUsage {
  assistantMessages: number;
  availability: 'reported' | 'unavailable';
  input: number;
  output: number;
  reasoning: number;
  /** An assistant message was aborted or never completed, so its usage may have been replaced by zero. */
  incomplete: boolean;
}

export interface Message { info: { id?: string; sessionID?: string; role: string; tokens?: { input: number; output: number; reasoning: number }; error?: { name?: string }; time?: { completed?: number } } }

export const validTokens = (tokens: Message['info']['tokens']): tokens is NonNullable<Message['info']['tokens']> => validUsageTokens(tokens);

export function summarizeUsage(messages: Message[]): SessionUsage {
  const usage: SessionUsage = { assistantMessages: 0, availability: 'unavailable', input: 0, output: 0, reasoning: 0, incomplete: false };
  for (const { info } of messages) {
    if (info.role !== 'assistant') continue;
    usage.assistantMessages++;
    // V3 §2.1.3: one shared criterion; an unfinished/aborted {0,0,0} placeholder is never promoted to reported usage.
    const valid = isValidReportedUsage(info);
    if (valid && validTokens(info.tokens)) { usage.availability = 'reported'; usage.input += info.tokens.input; usage.output += info.tokens.output; usage.reasoning += info.tokens.reasoning; }
    if (!valid || info.error?.name === 'MessageAbortedError' || info.time?.completed === undefined) usage.incomplete = true;
  }
  if (!usage.assistantMessages) usage.incomplete = true;
  return usage;
}
