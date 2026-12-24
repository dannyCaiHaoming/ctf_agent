// Pure computations over executions, usage and stop readiness (counts, fingerprints, notices). Depends on types.ts only.
import { basename } from 'node:path';
import { fingerprintJson } from '../progress-ledger.js';
import { isValidReportedUsage, validTokens as validUsageTokens } from '../model-reliability.js';
import type { ChildResult } from '../child-result.js';
import type { BindingChannelSnapshot, ChallengeChannelSnapshot, Execution, ExecutionSalvageSummary, Message, ReconStop, SessionUsage } from './types.js';
/** Workbook entry state predicates shared by stop warnings, stop readiness and round views; an absent status reads as the slot's initial state. */
type SlotStatus = { slot: string; status?: string };
export const isOpenHypothesis = (e: SlotStatus) => e.slot === 'hypotheses' && (e.status ?? 'open') === 'open';
export const isOpenQuestion = (e: SlotStatus) => e.slot === 'questions' && (e.status ?? 'open') === 'open';
export const isClosedQuestion = (e: SlotStatus) => e.slot === 'questions' && (e.status === 'answered' || e.status === 'dropped');
export const isProposedCandidate = (e: SlotStatus) => e.slot === 'candidate' && (e.status ?? 'proposed') === 'proposed';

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

/** V18 WP-P1: version of the call-family summary below; part of the hashed input, so a new rule never matches an old fingerprint. */
export const FAMILY_FINGERPRINT_VERSION = 1;
const familySegment = (seg: string) => /^\d+$/.test(seg) ? ':n' : /^[0-9a-f-]{8,}$/i.test(seg) ? ':h' : seg.length > 32 ? ':s' : seg;
const familyNames = (names: readonly string[]) => [...new Set(names.map(n => n.toLowerCase().slice(0, 32)))].sort().slice(0, 16);
/**
 * V18 WP-P1 (MF-14): the host's bounded canonical summary of an http.request/job.run call family, from listed fields only (method, origin, path
 * shape, query/header names, body kind; executable basename, argv count, flag names), hashed. Values, bodies and raw arguments never enter it.
 */
export function familyFingerprint(tool: string, args: Record<string, unknown>): string {
  let summary: Record<string, unknown>;
  if (tool === 'http.request') {
    let origin = null, path: string[] = [], query: string[] = [];
    try {
      const url = new URL(String(args.url));
      origin = url.origin; path = url.pathname.split('/').filter(Boolean).slice(0, 8).map(familySegment); query = familyNames([...url.searchParams.keys()]);
    } catch { /* an unparsable URL keeps a null origin */ }
    const headers = args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers) ? Object.keys(args.headers) : [];
    summary = { method: typeof args.method === 'string' ? args.method.toUpperCase().slice(0, 16) : 'GET', origin, path, query, headers: familyNames(headers),
      body: typeof args.body === 'string' ? 'text' : typeof args.body_base64 === 'string' ? 'base64' : typeof args.body_path === 'string' ? 'path' : 'none' };
  } else {
    const argv = Array.isArray(args.argv) ? args.argv.filter((a): a is string => typeof a === 'string') : [];
    summary = { executable: argv[0] !== undefined ? basename(argv[0]).slice(0, 64) : null, argc: Math.min(argv.length, 16),
      flags: familyNames(argv.slice(1).filter(a => a.startsWith('-')).map(a => a.split('=', 1)[0]!)), preparation: args.preparation !== undefined };
  }
  return fingerprintJson({ v: FAMILY_FINGERPRINT_VERSION, tool, ...summary }).slice(0, 16);
}
export const TELEMETRY_STATUS_KEYS = 8, TELEMETRY_EXIT_CODES = 16, TELEMETRY_PUBLISHED_REFS = 16;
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
export interface CompletionNotice { childID: string; state: 'completed' | 'error'; ref: string; text: string }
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
/**
 * V26.2 §2.1：`now` 是否已過本題首次 domain-solver 派發當時剩餘牆鐘的一半（等號成立，不以分鐘取整）。
 * 首次依派發記錄順序取同 (run, challengeId) 的第一筆，含已失敗、取消或結束者；時間缺漏、非有限或倒置時一律 false，不猜。
 */
export function isFirstSolverTurnPastHalfway(executions: Iterable<Execution>, execution: Execution, now: number, expiresAt: number): boolean {
  const { role, run, challengeId, dispatchedAt } = execution;
  if (role !== 'domain-solver' || typeof challengeId !== 'string' || challengeId === '') return false;
  if (dispatchedAt === undefined || ![dispatchedAt, now, expiresAt, expiresAt - dispatchedAt].every(Number.isFinite)) return false;
  if (expiresAt <= dispatchedAt || now < dispatchedAt) return false;
  for (const first of executions) {
    if (first.role !== 'domain-solver' || first.run !== run || first.challengeId !== challengeId) continue;
    // 同 ref 但派發時間不一致，表示傳入的不是宿主記錄本身，不採信其時間。
    return first.ref === execution.ref && first.dispatchedAt === dispatchedAt && now - dispatchedAt >= expiresAt - now;
  }
  return false;
}
/** The local stop of an execution, whichever host rule caused it; handed back through the one native notice path. */
export const localStopFor = (e: Execution): ReconStop | undefined => e.reliabilityStop ?? e.closureCapStop ?? e.staticAnalystCapStop;
/** Visible ids at most (overflow beyond it is counted, never hidden from the counts); closed questions at most 8 of them. */
export const STOP_READINESS_IDS_MAX = 16, STOP_READINESS_CLOSED_QUESTIONS_MAX = 8;
export const channelsHeader = (c: ChallengeChannelSnapshot | undefined): { channels?: Record<string, unknown> } => c ? { channels: compactChannels(c) } : {};
/** V18 WP-P1: the bounded, mostly enum view of a channel snapshot used in model-visible headers and Solver state (counts only where already shown). */
export function compactChannels(c: ChallengeChannelSnapshot, b?: BindingChannelSnapshot): Record<string, unknown> {
  const callbackRoom = (c.callback.challengeActiveRemaining ?? 0) > 0 && (c.callback.challengeTotalRemaining ?? 0) > 0 && (c.callback.runActiveRemaining ?? 0) > 0 && (c.callback.runTotalRemaining ?? 0) > 0;
  return { http: !c.http.applicable ? 'not_applicable' : c.http.targetUnreachable ? 'unreachable' : c.http.remainingHops > 0 ? 'available' : 'exhausted',
    jobs: c.jobs.remaining, ...(c.jobs.explorationRemaining !== undefined ? { exploration_jobs: c.jobs.explorationRemaining } : {}),
    callback: c.callback.status !== 'available' ? c.callback.status : callbackRoom ? 'available' : 'exhausted', any_active: c.anyActiveObservationChannel,
    ...(b?.roleJobsRemaining !== undefined ? { role_jobs: b.roleJobsRemaining } : {}),
    ...(b?.callbackSession ? { callback_session_remaining: Math.min(b.callbackSession.activeRemaining, b.callbackSession.totalRemaining) } : {}) };
}

/** V18 WP-P1: `finish=length` steps and an empty known child result, only when non-zero; an unknown result says nothing. */
export function childTruncationFacts(f: ChildResult | null | undefined): { childLengthTruncations?: number; emptyChildResult?: boolean } {
  if (!f || f.completeness === 'unknown') return {};
  const truncations = f.lengthSteps ?? (f.finish === 'length' ? 1 : 0);
  return { ...(truncations > 0 ? { childLengthTruncations: truncations } : {}), ...(f.textChars === 0 ? { emptyChildResult: true } : {}) };
}
