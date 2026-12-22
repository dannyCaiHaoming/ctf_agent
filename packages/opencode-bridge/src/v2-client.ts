import { randomInt } from 'node:crypto';
import { OpenCode, isSessionNotFoundError, type OpenCodeClient, type SessionCompactInput, type SessionInboxCompaction, type SessionInfo, type SessionMessageInfo } from '@opencode/client';

/**
 * V15 §3.2(b): host adapter over the public `@opencode/client@2.5.1` promise client. It keeps the call shape the
 * launcher already uses (`(input, { signal }) => Promise<{ data }>`) and maps v2 sessions, inboxes and messages to the
 * host's own projection. Every call forwards the caller's AbortSignal; nothing here decides success.
 */

export type RawOpenCodeClient = OpenCodeClient;
export interface CallOptions { signal?: AbortSignal; /** Accepted for call-site compatibility; every failure throws. */ throwOnError?: boolean }
export interface Result<T> { data: T }

export interface V2AgentSummary { id: string; name: string; mode: string; hidden: boolean; model?: { providerID: string; modelID: string } }
export interface V2SkillSummary { id: string; name: string; location: string }
export type V2SessionInfo = SessionInfo;
export type SessionStatusMap = Record<string, { type: 'busy' | 'idle' }>;
export interface PromptPart { type: 'text'; text: string; synthetic?: boolean }
export type { SessionCompactInput, SessionInboxCompaction };
/**
 * V18 WP-P5a: outcome of one `session.compact` enqueue. `enqueued` only means the engine accepted the compaction into the
 * session inbox — never that it ran or finished. `not_sent`: the caller's signal was already aborted before the request was
 * made. `unknown`: the request may or may not have been accepted (lost reply, timeout, abort mid-request, malformed reply);
 * the wrapper never re-enqueues, and a later retry must reuse the same `id` so the engine's idempotent enqueue drops a duplicate.
 */
export type CompactOutcome =
  | { state: 'enqueued'; id: string; compaction: SessionInboxCompaction; confirmedBy: 'reply' | 'inbox' }
  | { state: 'not_sent'; id: string; reason: 'aborted' }
  | { state: 'unknown'; id: string; reason: 'aborted' | 'error' | 'malformed_reply' };

export interface NormalizedError { name: string; data: { message?: string; statusCode?: number; type?: string } }
export interface NormalizedMessageInfo {
  id: string; sessionID: string; role: 'user' | 'assistant'; parentID?: string; agent?: string;
  finish?: string; error?: NormalizedError; tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
  time: { created?: number; completed?: number };
  /** R2-02 (a): `time.completed` was filled from the terminal idle record. */
  completedFromIdle?: true;
  /** R2-02 (b): a terminal projection synthesized from a failed/interrupted idle record. */
  sourceKind?: 'idle';
  /**
   * V19-A3: 0-based execution segment computed by this bridge (incremented after every `idle` record). Never copied from
   * a raw message field of the same name; it lets the classifier tell one execution from the next without guessing by time.
   */
  readonly executionSegment?: number;
  /** V19-A3: raw trigger type of a user-role projection (`type: user` or `type: synthetic`); absent on assistants. */
  readonly triggerKind?: 'user' | 'synthetic';
}
export type NormalizedPart =
  | { type: 'text'; text: string; synthetic?: true }
  | { type: 'reasoning'; text: string }
  | { type: 'tool'; id: string; callID: string; sessionID: string; messageID: string; tool: string;
      metadata: { providerExecuted: boolean | 'unknown' };
      state: { status: 'pending' | 'running' | 'completed' | 'error'; input?: unknown; metadata: Record<string, unknown>; output?: string; error?: string } };
export interface NormalizedMessage { info: NormalizedMessageInfo; parts: NormalizedPart[] }
/**
 * V20 §4.3: one engine `compaction` message. It is deliberately not a `NormalizedMessage`: a compaction is neither a trigger nor an
 * assistant, so mixing it into the list would change result classification. `tokens` is kept only when the three counters are legal;
 * a terminal compaction without them is the caller's "usage incomplete" signal (never a substituted 0).
 */
export interface NormalizedCompaction {
  id: string; status: 'running' | 'completed' | 'failed'; created?: number;
  tokens?: { input: number; output: number; reasoning: number; cache?: { read?: number; write?: number } };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

// ---------------------------------------------------------------------------------------------------------------
// Pagination (SF-02)
// ---------------------------------------------------------------------------------------------------------------

export class PaginationError extends Error {
  constructor(reason: string) { super(`opencode_pagination: ${reason}`); this.name = 'PaginationError'; }
}

/**
 * Follows the server's own `cursor.next` until it is absent/null. Every page must carry `data: []` and a plain-object
 * `cursor`; a missing, null, array or scalar cursor, an empty or non-string `next`, a repeated cursor or more than
 * `maxPages` pages refuses the whole read (no partial result). Items are concatenated, never merged by id.
 */
export async function paginateAll<T>(fetchPage: (cursor: string | undefined, signal: AbortSignal | undefined) => Promise<unknown>,
  options: { maxPages?: number; signal?: AbortSignal } = {}): Promise<T[]> {
  const maxPages = options.maxPages ?? 100;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new PaginationError('maxPages must be a positive integer');
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 1; ; page++) {
    options.signal?.throwIfAborted();
    const response = await fetchPage(cursor, options.signal);
    options.signal?.throwIfAborted();
    if (!isPlainObject(response) || !Array.isArray(response.data)) throw new PaginationError('page data is not an array');
    if (!isPlainObject(response.cursor)) throw new PaginationError('page cursor is not an object');
    const { next, previous } = response.cursor;
    if (previous !== undefined && previous !== null && typeof previous !== 'string') throw new PaginationError('cursor.previous is not a string');
    items.push(...(response.data as T[]));
    if (next === undefined || next === null) return items;
    if (typeof next !== 'string' || next === '') throw new PaginationError('cursor.next is empty or not a string');
    if (seen.has(next)) throw new PaginationError('cursor.next repeated');
    if (page >= maxPages) throw new PaginationError(`more than ${maxPages} pages`);
    seen.add(next);
    cursor = next;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Errors and messages (MF-06, R2-02)
// ---------------------------------------------------------------------------------------------------------------

/**
 * One error projection for exported messages, the retry hook and step/execution failures. `aborted` becomes
 * `MessageAbortedError`; structured v2 types map onto the host's provider-error names; only a legal 100..599 status is
 * kept; `response.body` is never read or kept.
 */
export function normalizeV2Error(error: unknown): NormalizedError | undefined {
  if (error === undefined || error === null) return undefined;
  if (!isPlainObject(error)) return { name: 'UnknownError', data: {} };
  const type = typeof error.type === 'string' ? error.type.slice(0, 200) : '';
  const message = typeof error.message === 'string' ? error.message.slice(0, 2000) : undefined;
  const statusCode = typeof error.status === 'number' && Number.isSafeInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : undefined;
  const t = type.toLowerCase();
  const name = t === 'aborted' || /abort|interrupt/.test(t) ? 'MessageAbortedError'
    : /auth|unauthori[sz]ed|forbidden|api[-_]?key|credential/.test(t) || statusCode === 401 || statusCode === 403 ? 'ProviderAuthError'
    : /context[-_. ]?(?:overflow|length|window)/.test(t) ? 'ContextOverflowError'
    : /content[-_. ]?filter/.test(t) ? 'ContentFilterError'
    : /output[-_. ]?length|max[-_. ]?tokens/.test(t) ? 'MessageOutputLengthError'
    : /provider|api|http|request|rate|server|network|timeout|overload|unavailable/.test(t) || statusCode !== undefined ? 'APIError'
    : 'UnknownError';
  return { name, data: { ...(message !== undefined ? { message } : {}), ...(statusCode !== undefined ? { statusCode } : {}), ...(type ? { type } : {}) } };
}

/** Text of v2 tool content (`{ type: 'text' }` items joined by a newline); files are not text. */
export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(item => isPlainObject(item) && item.type === 'text' && typeof item.text === 'string').map(item => (item as { text: string }).text).join('\n');
}

export function normalizeV2Content(content: unknown, messageID: string, sessionID: string): NormalizedPart[] {
  if (!Array.isArray(content)) return [];
  const parts: NormalizedPart[] = [];
  for (const p of content) {
    if (!isPlainObject(p)) continue;
    if ((p.type === 'text' || p.type === 'reasoning') && typeof p.text === 'string') { parts.push({ type: p.type, text: p.text }); continue; }
    if (p.type !== 'tool' || !isPlainObject(p.state) || typeof p.id !== 'string' || typeof p.name !== 'string') continue;
    const state = p.state;
    const status = state.status === 'streaming' ? 'pending' : state.status;
    if (status !== 'pending' && status !== 'running' && status !== 'completed' && status !== 'error') continue;
    const error = isPlainObject(state.error) ? state.error : undefined;
    parts.push({
      type: 'tool', id: p.id, callID: p.id, sessionID, messageID, tool: p.name,
      metadata: { providerExecuted: p.executed === false ? false : p.executed === true ? true : 'unknown' },
      state: {
        status,
        ...(state.input !== undefined ? { input: state.input } : {}),
        metadata: { ...(isPlainObject(state.metadata) ? state.metadata : {}), ...(error?.type === 'aborted' ? { interrupted: true } : {}) },
        ...(status === 'completed' ? { output: extractTextContent(state.content) } : {}),
        ...(status === 'error' ? { error: typeof error?.message === 'string' ? error.message : 'tool error' } : {})
      }
    });
  }
  return parts;
}

/**
 * v2 message list (ascending) -> host projection. Executions are segmented by `idle` records. Inside a segment an
 * assistant gets `parentID` only when exactly one trigger (user/synthetic) is pending since the previous assistant
 * and that trigger has a unique non-empty id and finite `time.created`; otherwise the assistant is still emitted with
 * its own id/time but `parentID: undefined`, so result classification fails closed instead of falling back to an
 * older segment. A failed/interrupted `idle` completes the segment's errored assistant (R2-02 a) or, without one,
 * adds a terminal projection built from the idle record itself (R2-02 b).
 *
 * V19-A3: every emitted projection carries the bridge's own `executionSegment` (0-based, incremented once per `idle`
 * after that idle's own handling, so an idle-synthesized terminal stays in the segment it closes), and user-role
 * projections carry `triggerKind` from the raw `type`. Callers must normalize the complete, concatenated message list
 * once: per-page normalization would restart the segment count and break parent binding across pages.
 */
export function normalizeV2Messages(sessionID: string, rawMessages: readonly unknown[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  const idCounts = new Map<string, number>();
  for (const m of rawMessages) if (isPlainObject(m) && nonEmpty(m.id)) idCounts.set(m.id, (idCounts.get(m.id) ?? 0) + 1);
  const validTrigger = (m: Record<string, unknown>) => nonEmpty(m.id) && idCounts.get(m.id) === 1 && isPlainObject(m.time) && finite(m.time.created);
  const resolvePendingParent = (triggers: readonly Record<string, unknown>[]): string | undefined => {
    if (!triggers.length) return undefined;
    if (triggers.length === 1) return validTrigger(triggers[0]!) ? triggers[0]!.id as string : undefined;
    let userCount = 0;
    for (const t of triggers) {
      if (!validTrigger(t)) return undefined;
      if (t.type === 'user') userCount++;
    }
    if (userCount > 1) return undefined;
    for (let i = 1; i < triggers.length; i++) {
      const prevCreated = (triggers[i - 1]!.time as Record<string, unknown>).created as number;
      const currCreated = (triggers[i]!.time as Record<string, unknown>).created as number;
      if (prevCreated >= currCreated) return undefined;
    }
    return triggers[triggers.length - 1]!.id as string;
  };
  let pending: Array<Record<string, unknown>> = [];
  let parent: string | undefined;
  let segment: NormalizedMessage[] = [];
  let segmentNo = 0;
  const time = (m: Record<string, unknown>): NormalizedMessageInfo['time'] => {
    const t = isPlainObject(m.time) ? m.time : {};
    return { ...(t.created !== undefined ? { created: t.created as number } : {}), ...(t.completed !== undefined ? { completed: t.completed as number } : {}) };
  };
  for (const m of rawMessages) {
    if (!isPlainObject(m)) continue;
    if (m.type === 'user' || m.type === 'synthetic') {
      pending.push(m);
      out.push({ info: { id: m.id as string, sessionID, role: 'user', time: time(m), executionSegment: segmentNo, triggerKind: m.type },
        parts: [m.type === 'synthetic' ? { type: 'text', synthetic: true, text: String(m.text ?? '') } : { type: 'text', text: String(m.text ?? '') }] });
      continue;
    }
    if (m.type === 'assistant') {
      if (pending.length) { parent = resolvePendingParent(pending); pending = []; }
      const error = normalizeV2Error(m.error);
      const tokens = m.tokens as NormalizedMessageInfo['tokens'] | undefined;
      const message: NormalizedMessage = {
        info: { id: m.id as string, sessionID, role: 'assistant', parentID: parent, agent: m.agent as string | undefined,
          finish: m.finish as string | undefined, error, ...(tokens ? { tokens } : {}), time: time(m), executionSegment: segmentNo },
        parts: normalizeV2Content(m.content, m.id as string, sessionID)
      };
      out.push(message); segment.push(message);
      continue;
    }
    if (m.type === 'idle') {
      if (m.outcome === 'failed' || m.outcome === 'interrupted') {
        const idleCreated = isPlainObject(m.time) ? m.time.created : undefined;
        const errored = segment.filter(a => a.info.error).at(-1);
        if (errored) {
          if (!finite(errored.info.time.completed) && finite(idleCreated)) {
            errored.info.time = { ...errored.info.time, completed: idleCreated };
            errored.info.completedFromIdle = true;
          }
        } else {
          const segmentParent = pending.length ? resolvePendingParent(pending) : parent;
          out.push({ info: { id: m.id as string, sessionID, role: 'assistant', parentID: segmentParent, finish: 'error', sourceKind: 'idle',
            error: normalizeV2Error(m.error ?? { type: m.outcome === 'interrupted' ? 'aborted' : 'unknown', message: m.outcome }),
            time: { ...(idleCreated !== undefined ? { created: idleCreated as number, completed: idleCreated as number } : {}) }, executionSegment: segmentNo }, parts: [] });
        }
      }
      pending = []; parent = undefined; segment = []; segmentNo++;
    }
  }
  return out;
}

/** V20 §4.3: the `compaction` records of a complete raw message list, in engine order; ids are unique (a repeated id keeps its first record). */
export function extractCompactions(rawMessages: readonly unknown[]): NormalizedCompaction[] {
  const out: NormalizedCompaction[] = [];
  const seen = new Set<string>();
  const counter = (v: unknown): v is number => finite(v) && v >= 0;
  for (const m of rawMessages) {
    if (!isPlainObject(m) || m.type !== 'compaction' || !nonEmpty(m.id) || seen.has(m.id)) continue;
    if (m.status !== 'running' && m.status !== 'completed' && m.status !== 'failed') continue;
    seen.add(m.id);
    const t = isPlainObject(m.tokens) ? m.tokens : undefined;
    // Read each untrusted property once so a getter cannot pass validation and return a different value on copy.
    const input = t?.input, output = t?.output, reasoning = t?.reasoning, cache = isPlainObject(t?.cache) ? t.cache : undefined;
    const read = cache?.read, write = cache?.write;
    const cacheOut = { ...(counter(read) ? { read } : {}), ...(counter(write) ? { write } : {}) };
    const created = isPlainObject(m.time) && finite(m.time.created) ? m.time.created : undefined;
    out.push({ id: m.id, status: m.status, ...(created !== undefined ? { created } : {}),
      ...(counter(input) && counter(output) && counter(reasoning)
        ? { tokens: { input, output, reasoning, ...(Object.keys(cacheOut).length ? { cache: cacheOut } : {}) } } : {}) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------------------------

const ID_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
let lastIdTimestamp = 0, idCounter = 0;
/** Ascending `msg_` id in the engine's identifier layout (timestamp + counter, then random base62). */
export function createMessageID(now = Date.now()): string {
  if (now !== lastIdTimestamp) { lastIdTimestamp = now; idCounter = 0; }
  idCounter++;
  const value = BigInt(now) * 0x1000n + BigInt(idCounter);
  const time = Array.from({ length: 6 }, (_, i) => Number((value >> BigInt(40 - 8 * i)) & 0xffn).toString(16).padStart(2, '0')).join('');
  let random = '';
  for (let i = 0; i < 14; i++) random += ID_CHARS[randomInt(62)];
  return `msg_${time}${random}`;
}

export interface V2ClientOptions { baseUrl: string; password: string; directory: string; fetch?: typeof globalThis.fetch }

/** The host adapter; `raw` stays available for the plugin readiness gate and probes. */
export function createV2Client(options: V2ClientOptions) {
  const raw: RawOpenCodeClient = OpenCode.make({
    baseUrl: options.baseUrl,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${options.password}`).toString('base64')}` },
    ...(options.fetch ? { fetch: options.fetch } : {})
  });
  return wrapV2Client(raw, options.directory);
}

export function wrapV2Client(raw: RawOpenCodeClient, directory: string) {
  const location = { directory };
  const sessionAgents = new Map<string, string>();
  const tracked = new Set<string>();
  const queues = new Map<string, Promise<unknown>>();
  const request = (opts?: CallOptions) => (opts?.signal ? { signal: opts.signal } : undefined);
  /** Per-session serialization: an agent switch and its enqueue never interleave with another enqueue. */
  const serialize = <T>(sessionID: string, run: () => Promise<T>): Promise<T> => {
    const previous = queues.get(sessionID) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    const settled = next.catch(() => undefined);
    queues.set(sessionID, settled);
    void settled.then(() => { if (queues.get(sessionID) === settled) queues.delete(sessionID); });
    return next;
  };
  const inboxCount = async (sessionID: string, opts?: CallOptions): Promise<number> => {
    const inbox = await raw.session.inbox.list({ sessionID }, request(opts));
    if (!Array.isArray(inbox)) throw new Error('opencode_inbox: response is not an array');
    return inbox.length;
  };
  const active = async (opts?: CallOptions): Promise<Record<string, unknown>> => {
    const value = await raw.session.active(request(opts));
    if (!isPlainObject(value)) throw new Error('opencode_active: response is not an object');
    return value;
  };

  return {
    raw,
    directory,
    /** Adds a session to the inbox check of `session.status` (root, woken parents). */
    track(sessionID: string) { if (nonEmpty(sessionID)) tracked.add(sessionID); },
    app: {
      async agents(_input: Record<string, never> = {}, opts?: CallOptions): Promise<Result<V2AgentSummary[]>> {
        const listed = await raw.agent.list({ location }, request(opts));
        return { data: listed.data.map(a => ({ id: a.id, name: a.name, mode: a.mode, hidden: a.hidden,
          ...(a.model ? { model: { providerID: a.model.providerID, modelID: a.model.id } } : {}) })) };
      },
      async skills(_input: Record<string, never> = {}, opts?: CallOptions): Promise<Result<V2SkillSummary[]>> {
        const listed = await raw.skill.list({ location }, request(opts));
        return { data: listed.data.map(s => ({ id: s.id, name: s.name, location: s.path })) };
      }
    },
    session: {
      async create(input: { title?: string; agent?: string; parentID?: string }, opts?: CallOptions): Promise<Result<V2SessionInfo>> {
        const info = await raw.session.create({ ...(input.title !== undefined ? { title: input.title } : {}), ...(input.agent !== undefined ? { agent: input.agent } : {}),
          ...(input.parentID !== undefined ? { parentID: input.parentID } : {}), location }, request(opts));
        tracked.add(info.id);
        if (input.agent !== undefined) sessionAgents.set(info.id, input.agent);
        else if (info.agent) sessionAgents.set(info.id, info.agent);
        return { data: info };
      },
      async get(input: { sessionID: string }, opts?: CallOptions): Promise<Result<V2SessionInfo>> {
        return { data: await raw.session.get({ sessionID: input.sessionID }, request(opts)) };
      },
      async children(input: { sessionID: string }, opts?: CallOptions): Promise<Result<V2SessionInfo[]>> {
        const data = await paginateAll<V2SessionInfo>((cursor, signal) =>
          raw.session.list({ parentID: input.sessionID, limit: 100, ...(cursor !== undefined ? { cursor } : {}) }, signal ? { signal } : undefined),
        { maxPages: 100, ...(opts?.signal ? { signal: opts.signal } : {}) });
        return { data };
      },
      /**
       * `running` -> `busy`. A tracked session that is not running but still holds inbox input is also `busy`, so a
       * reply to an older input is never settled while newer input waits for delivery. Deleted sessions drop out.
       */
      async status(_input: Record<string, never> = {}, opts?: CallOptions): Promise<Result<SessionStatusMap>> {
        const running = await active(opts);
        const data: SessionStatusMap = {};
        for (const [id, state] of Object.entries(running)) {
          if (!isPlainObject(state) || state.type !== 'running') throw new Error('opencode_active: unknown session state');
          data[id] = { type: 'busy' };
        }
        await Promise.all([...tracked].filter(id => !data[id]).map(async id => {
          try { data[id] = { type: (await inboxCount(id, opts)) > 0 ? 'busy' : 'idle' }; }
          catch (error) { if (isSessionNotFoundError(error)) { tracked.delete(id); return; } throw error; }
        }));
        return { data };
      },
      /**
       * One logical enqueue = one fixed id (`messageID` or one generated id). A retry after an unknown transport
       * result must pass the same `messageID` so the engine's idempotent enqueue drops the duplicate.
       */
      async promptAsync(input: { sessionID: string; agent?: string; parts: PromptPart[]; messageID?: string }, opts?: CallOptions): Promise<Result<{ id: string }>> {
        if (!Array.isArray(input.parts) || !input.parts.length || input.parts.some(p => !isPlainObject(p) || p.type !== 'text' || typeof p.text !== 'string')) throw new Error('opencode_prompt: parts must be text');
        const synthetic = input.parts[0]!.synthetic === true;
        if (input.parts.some(p => (p.synthetic === true) !== synthetic)) throw new Error('opencode_prompt: mixed synthetic and user parts');
        if (input.messageID !== undefined && !/^msg_/.test(input.messageID)) throw new Error('opencode_prompt: messageID must start with msg_');
        const id = input.messageID ?? createMessageID();
        const text = input.parts.map(p => p.text).join('\n');
        tracked.add(input.sessionID);
        return serialize(input.sessionID, async () => {
          if (input.agent !== undefined && sessionAgents.get(input.sessionID) !== input.agent) {
            await raw.session.switchAgent({ sessionID: input.sessionID, agent: input.agent }, request(opts));
            sessionAgents.set(input.sessionID, input.agent);
          }
          if (synthetic) await raw.session.synthetic({ sessionID: input.sessionID, id, text, delivery: 'steer' }, request(opts));
          else await raw.session.prompt({ sessionID: input.sessionID, id, text, delivery: 'steer' }, request(opts));
          return { data: { id } };
        });
      },
      /**
       * `interrupted: true` -> stopped. `interrupted: false` -> stopped only when the session is not running and its
       * inbox is empty. Any other reply shape throws (the caller records an unknown result).
       */
      async abort(input: { sessionID: string }, opts?: CallOptions): Promise<Result<boolean>> {
        const reply = await raw.session.interrupt({ sessionID: input.sessionID }, request(opts)) as unknown;
        if (!isPlainObject(reply) || typeof reply.interrupted !== 'boolean') throw new Error('opencode_interrupt: malformed reply');
        if (reply.interrupted) return { data: true };
        const running = await active(opts);
        if (Object.hasOwn(running, input.sessionID)) return { data: false };
        return { data: (await inboxCount(input.sessionID, opts)) === 0 };
      },
      /**
       * V18 WP-P5a: thin wrapper over the public `raw.session.compact` (bridge contract only; the launcher never triggers it).
       * One logical enqueue = one fixed `id` (the caller's or one generated id), sent through the same per-session queue as
       * `promptAsync`, with the caller's AbortSignal forwarded. A failed request is never retried here: when the caller's
       * signal is still live the inbox is read once for the same id (a hit confirms the enqueue), otherwise the outcome stays
       * `unknown`. An inbox miss is not proof of absence (a delivered compaction leaves the inbox), so it is `unknown` too.
       */
      async compact(input: SessionCompactInput, opts?: CallOptions): Promise<Result<CompactOutcome>> {
        if (!isPlainObject(input) || !nonEmpty(input.sessionID)) throw new Error('opencode_compact: sessionID is required');
        if (input.id !== undefined && !/^msg_/.test(input.id)) throw new Error('opencode_compact: id must start with msg_');
        if (input.delivery !== undefined && input.delivery !== 'steer' && input.delivery !== 'queue') throw new Error('opencode_compact: delivery must be steer or queue');
        const { sessionID } = input;
        const id = input.id ?? createMessageID();
        const body: SessionCompactInput = { sessionID, id, ...(input.delivery !== undefined ? { delivery: input.delivery } : {}) };
        const accepted = (reply: unknown): reply is SessionInboxCompaction =>
          isPlainObject(reply) && reply.id === id && reply.type === 'compaction' && (reply.sessionID === undefined || reply.sessionID === sessionID);
        tracked.add(sessionID);
        return serialize(sessionID, async (): Promise<Result<CompactOutcome>> => {
          if (opts?.signal?.aborted) return { data: { state: 'not_sent', id, reason: 'aborted' } };
          let reply: unknown;
          try { reply = await raw.session.compact(body, request(opts)); }
          catch {
            if (opts?.signal?.aborted) return { data: { state: 'unknown', id, reason: 'aborted' } };
            try {
              const inbox = await raw.session.inbox.list({ sessionID }, request(opts)) as unknown;
              const hit = Array.isArray(inbox) ? inbox.find(accepted) : undefined;
              if (hit) return { data: { state: 'enqueued', id, compaction: hit, confirmedBy: 'inbox' } };
            } catch { /* the status check is best-effort; its failure keeps the outcome unknown */ }
            return { data: { state: 'unknown', id, reason: opts?.signal?.aborted ? 'aborted' : 'error' } };
          }
          if (!accepted(reply)) return { data: { state: 'unknown', id, reason: 'malformed_reply' } };
          return { data: { state: 'enqueued', id, compaction: reply, confirmedBy: 'reply' } };
        });
      },
      async messages(input: { sessionID: string }, opts?: CallOptions): Promise<Result<NormalizedMessage[]> & { compactions: NormalizedCompaction[] }> {
        const raws = await paginateAll<SessionMessageInfo>((cursor, signal) =>
          raw.message.list({ sessionID: input.sessionID, limit: 100, ...(cursor === undefined ? { order: 'asc' as const } : { cursor }) }, signal ? { signal } : undefined),
        { maxPages: 100, ...(opts?.signal ? { signal: opts.signal } : {}) });
        // V19-A3: normalize once over every page so segment numbers and pending triggers continue across page boundaries.
        return { data: normalizeV2Messages(input.sessionID, raws), compactions: extractCompactions(raws) };
      }
    }
  };
}
export type V2Client = ReturnType<typeof wrapV2Client>;
