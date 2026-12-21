/** V14: host counters of one execution. Integers, HTTP status codes and publication refs only; never text, paths, URLs or arguments. */
interface ExecutionTelemetry {
  published: number; publishedRefs: string[]; workbookEntries: number;
  http: { ok: number; failed: number; statusCodes: Record<string, number> };
  job: { exited: number; timedOut: number; other: number; exitCodes: number[] };
  cleanupUnknown: number;
}
export interface ExecutionSalvageSummary extends ExecutionTelemetry { execution: string;
  /** The child stop had not finished when this view was taken. */
  stopPending?: true;
  /** The child stop itself failed; the counts are what the host had recorded by then. */
  stopFailed?: true }
/** V14: UTF-8 byte cap of the inventory line handed to the parent. */
export const SALVAGE_LINE_MAX_BYTES = 256;
/** One fixed-format line; refs are dropped from the tail until it fits, and counts are clamped so the fixed part always does. */
export function formatSalvageLine(s: ExecutionSalvageSummary): string {
  const n = (value: number) => String(Math.min(value, 999_999));
  const head = `salvage(exec=${s.execution}): pub=${n(s.published)} wb=${n(s.workbookEntries)} http=${n(s.http.ok)}/${n(s.http.failed)} job=${n(s.job.exited)}/${n(s.job.timedOut)}/${n(s.job.other)} unk=${n(s.cleanupUnknown)}` +
    (s.stopPending ? ' stop_pending=true' : '') + (s.stopFailed ? ' stop_failed=true' : '');
  for (let count = s.publishedRefs.length; count > 0; count--) {
    const line = `${head} refs=[${s.publishedRefs.slice(0, count).join(',')}]`;
    if (Buffer.byteLength(line) <= SALVAGE_LINE_MAX_BYTES) return line;
  }
  return head;
}
/** One background completion notice: the child it names, its terminal state and the host execution ref from `[ctf:<ref>]`. */
interface CompletionNotice { childID: string; state: 'completed' | 'error'; ref: string; text: string }
const V1_COMPLETION_NOTICE = /^<task id="([\w.-]+)" state="(completed|error)">\n<summary>Background task (?:completed|failed): \[ctf:([a-f0-9-]{36})\]<\/summary>/;
const V2_COMPLETION_NOTICE = /^\s*<background-result kind="subagent"((?:\s+[A-Za-z][\w-]*="[^"<>]*")*)\s*>/;
/** v2 terminal states of a background subagent; every non-`completed` one is a failed execution. Others are not notices. */
const V2_NOTICE_STATES: Readonly<Record<string, CompletionNotice['state']>> = { completed: 'completed', error: 'error', failed: 'error', cancelled: 'error', interrupted: 'error' };
/** Parses the opening of a native background notice; a repeated attribute, a missing child id or not exactly one `[ctf:<ref>]` is no notice. */
export function parseCompletionNotice(text: string): CompletionNotice | undefined {
  const v1 = V1_COMPLETION_NOTICE.exec(text);
  if (v1) return { childID: v1[1]!, state: v1[2] as CompletionNotice['state'], ref: v1[3]!, text };
  const v2 = V2_COMPLETION_NOTICE.exec(text);
  if (!v2) return undefined;
  const attrs = new Map<string, string>();
  for (const m of v2[1]!.matchAll(/([A-Za-z][\w-]*)="([^"<>]*)"/g)) { if (attrs.has(m[1]!)) return undefined; attrs.set(m[1]!, m[2]!); }
  const childID = attrs.get('sessionID'), state = Object.hasOwn(V2_NOTICE_STATES, attrs.get('state') ?? '') ? V2_NOTICE_STATES[attrs.get('state')!] : undefined;
  const refs = new Set([...(attrs.get('description') ?? '').matchAll(/\[ctf:([a-f0-9-]{36})\]/g)].map(m => m[1]!));
  if (!childID || !/^[\w.-]{1,128}$/.test(childID) || !state || refs.size !== 1) return undefined;
  return { childID, state, ref: [...refs][0]!, text };
}
