// Response tail shared by the scripted localhost providers of the manual probes.
import type { ServerResponse } from 'node:http';

/**
 * Writes one scripted OpenAI-compatible completion (delta, finish reason, usage, [DONE]) and ends the response.
 * The caller writes the response head first; `base` carries the chunk id, object, created and model.
 */
export function endScriptedCompletion(response: ServerResponse, base: object, delta: object, finishReason: string, usage: object): void {
  for (const chunk of [{ ...base, choices: [{ index: 0, delta, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
    { ...base, choices: [], usage }]) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end('data: [DONE]\n\n');
}
