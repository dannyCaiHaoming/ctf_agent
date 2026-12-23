// 控制器閉包放在這裡：所有跨 hook 的 session 狀態集中於此，不依賴插件模組即可測試。
import { Schema } from 'effect';
import { descriptions } from './descriptions.js';
import { completionText, syncText, type CompletionDisplay, type DecisionFacts } from './display.js';
import { CALLBACK_ARG_HINTS, canonicalJson, clampRequestMaxTokens, classifyCallbackCreateArgError, errorFacts, errorName, extractStepTokens, finite, isOptionsObject, isPlainObject, isSubagentBackgroundResult, nonEmpty, observeRequestMaxTokens, positiveInt, retryHint, sha256, statusOf, textOf, truncateUtf8, type JsonObject } from './facts.js';
import { schemas } from './schemas.js';
import type { CanonicalMessage, CompactionEvent, ContextEvent, ControllerDeps, CTFPluginOptions, EngineEvent, ManagedTool, PromptEvent, RequestMessageView, RetryEvent, ToolAfterEvent, ToolBeforeEvent, ToolCallContext, ToolContent } from './types.js';

// -----------------------------------------------------------------------------------------------------------------
// Controller: everything the OpenCode hooks need, testable without the engine.
// -----------------------------------------------------------------------------------------------------------------

export const managedToolId = (name: string) => `ctf_${name.replaceAll('.', '_')}`;

type Delivery = { version: string; placement: 'chat.message' | 'tool.execute.after'; messageID?: string; callID?: string };
type PendingCall = { sessionID: string; messageID: string; callID: string; tool: string; argsDigest: string; timeoutMs: number; createdAt: number };
type Admission = {
  admitNo: number; maxOutputTokens: number; agent: string; providerID: string; modelID: string; triggerMessageID: string | undefined; contextDigest: string;
  assistantMessageID: string | null; scheduledAssistantID: string | null; scheduledAttempt: number | null;
  minDurableSeq: number; hasStepStarted: boolean; stepTerminalObserved: boolean;
  /** V22 §3.3: highest retry number seen for this admission (0 before any retry), counted like the host tracker, and the phases reported for it. */
  attempt: number; phasesSent: Set<StreamPhase>;
};
type StreamPhase = 'reasoning' | 'output';
type PendingRetry = { admitNo: number; assistantMessageID: string; agent: string; providerID: string; modelID: string; attempt: number; maxOutputTokens: number; triggerMessageID: string | undefined; contextDigest: string };
type SyntheticState = { inflight?: Promise<void>; accepted: boolean; displays?: CompletionDisplay[]; contextDone: boolean; contextText?: string };

const PENDING_CALL_TTL_MS = 15 * 60_000;
const ACTIVITY_MS = 200;
/** V20 §4.2: bytes of the latest dispatch text that are re-presented after a compaction. */
const DISPATCH_ANCHOR_MAX_BYTES = 8192;
/**
 * V20 §4.2: fixed retention rules appended to the compaction system prompt. The engine's own template stays the only structure: the rules
 * say so explicitly and never contain the legacy "Additional Context" heading the engine uses to recognise an old summary format.
 */
export const COMPACTION_RETENTION_RULES = [
  'Retention rules from the host for this summary. Put everything into the sections of the template you were given; do not add headings or sections.',
  'Keep, one item per line and only as facts: routes already tried that failed, each with its reason; exact values still needed (identifiers, offsets, hashes, parameters, commands); artifact refs; workbook entry ids; jobs not yet finished (job id and purpose).',
  'State uncertainty plainly. Do not invent results.'
].join('\n');

type DispatchText = ReturnType<typeof truncateUtf8>;
/** Per (session, compaction id): the fixed re-anchor text, computed once (single flight) and then reused byte for byte. */
type AnchorState = { inflight?: Promise<void>; text?: string };

export function createCtfAgentController(options: CTFPluginOptions, deps: ControllerDeps = {}) {
  const url = new URL(options.controlUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || typeof options.controlToken !== 'string' || options.controlToken.length < 32 ||
    !Array.isArray(options.tools)) throw new Error('invalid authenticated loopback control service');
  if (options.tools.some(name => !Object.hasOwn(schemas, name))) throw new Error('tool is not in the managed tool manifest');
  const contextEnabled = options.tools.includes('recon.note');
  const byId = new Map(options.tools.map(name => [managedToolId(name), name]));

  // Append-only investigation context: last version visible in each session's history, and appends not yet reported as sent.
  const visibleContext = new Map<string, string>(), pendingContext = new Map<string, Delivery[]>();
  const pendingCalls = new Map<string, PendingCall>(), beforeInflight = new Set<string>();
  const sessionEpoch = new Map<string, number>();
  const sessionAgents = new Map<string, string>();
  const activeAdmission = new Map<string, Admission>(), pendingRetry = new Map<string, PendingRetry>();
  const lastDurableSeq = new Map<string, number>();
  const toolTrack = new Map<string, { name?: string; input?: unknown }>();
  const syntheticStates = new Map<string, SyntheticState>();
  // V20 §4.2: only the `prompt` hook feeds `lastDispatch` (never a background notice), `anchorStates` is keyed by session + compaction id, and the two
  // counters decide whether a `session.compaction.ended` event is late (its compaction was already re-anchored by the context path).
  const lastDispatch = new Map<string, DispatchText>(), anchorStates = new Map<string, AnchorState>();
  const anchoredCompactions = new Map<string, number>(), endedCompactions = new Map<string, number>();
  const idleSent = new Set<string>();
  const chains = new Map<string, Promise<void>>();
  const activityAt = new Map<string, number>(), activityPending = new Map<string, JsonObject>(), activityTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const callKey = (sessionID: string, messageID: string, callID: string) => `${sessionID}\0${messageID}\0${callID}`;
  const bumpEpoch = (sessionID: string) => sessionEpoch.set(sessionID, (sessionEpoch.get(sessionID) ?? 0) + 1);
  const dropPrefixed = <V>(map: Map<string, V> | Set<string>, sessionID: string) => {
    for (const key of [...map.keys()]) if (key.startsWith(`${sessionID}\0`)) map.delete(key);
  };

  const control = async (sessionID: string, operation: string, input: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<unknown> => {
    let response: Response;
    const effectiveTimeout = timeoutMs ?? options.requestTimeoutMs ?? 15000;
    const limit = AbortSignal.timeout(effectiveTimeout);
    try {
      // Long RPCs ask the control service for `\n` keepalives so idle-connection limits never cut a pending reply.
      response = await fetch(url, {
        method: 'POST', signal: signal ? AbortSignal.any([signal, limit]) : limit,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${options.controlToken}`, ...(effectiveTimeout > 60_000 ? { 'x-ctf-heartbeat': '1' } : {}) },
        body: JSON.stringify({ sessionID, operation, input })
      });
    } catch { throw new Error('denied: control unavailable'); }
    let payload: { result?: unknown; error?: unknown } = {};
    try { payload = await response.json() as typeof payload; } catch { if (signal?.aborted || limit.aborted) throw new Error('denied: control unavailable'); /* handled below */ }
    if (!response.ok || !isPlainObject(payload) || !('result' in payload)) throw new Error(isPlainObject(payload) && typeof payload.error === 'string' && payload.error.length <= 400 ? payload.error : 'denied: control reply');
    return payload.result;
  };
  /** Projection failure propagates (fail closed); the same version is never appended twice to one session. */
  const appendContext = async (sessionID: string, delivery: Omit<Delivery, 'version'>): Promise<string | undefined> => {
    if (!contextEnabled) return;
    const projection = await control(sessionID, 'context.prepare', { ...delivery, visibleVersion: visibleContext.get(sessionID) }) as { text?: string; version?: string; unchanged?: boolean; supplement?: boolean } | null;
    // `supplement`: a one-shot block (not part of the version) riding on the visible version; the same-version guard must not drop it.
    if (!projection?.text || !projection.version || projection.unchanged || visibleContext.get(sessionID) === projection.version && projection.supplement !== true) return;
    visibleContext.set(sessionID, projection.version);
    pendingContext.set(sessionID, [...pendingContext.get(sessionID) ?? [], { version: projection.version, ...delivery }]);
    return projection.text;
  };
  /** Per-session ordered delivery of observation RPCs (model/process/task events); failures never block the queue. */
  const enqueue = (sessionID: string, operation: string, payload: unknown): Promise<void> => {
    if (!nonEmpty(sessionID)) return Promise.resolve();
    const next = (chains.get(sessionID) ?? Promise.resolve()).then(() => control(sessionID, operation, payload)).then(() => undefined, () => undefined);
    chains.set(sessionID, next);
    void next.then(() => { if (chains.get(sessionID) === next) chains.delete(sessionID); });
    return next;
  };
  const reportModel = (sessionID: string, payload: JsonObject) => enqueue(sessionID, 'model.event', payload);
  /** `owner` is captured with the event, so a payload waiting for the throttle keeps the attempt it was observed in. */
  const streamActivity = (sessionID: unknown, messageID: unknown, partType: string, owner?: Admission): Promise<void> => {
    if (!nonEmpty(sessionID)) return Promise.resolve();
    const payload = { kind: 'stream_activity', ...(typeof messageID === 'string' ? { messageID } : {}), partType, ...(owner ? { admitNo: owner.admitNo, attempt: owner.attempt } : {}) };
    const now = Date.now(), last = activityAt.get(sessionID) ?? 0;
    if (now - last >= ACTIVITY_MS && !activityTimers.has(sessionID)) { activityAt.set(sessionID, now); return reportModel(sessionID, payload); }
    activityPending.set(sessionID, payload);
    if (activityTimers.has(sessionID)) return Promise.resolve();
    const timer = setTimeout(() => {
      activityTimers.delete(sessionID);
      const pending = activityPending.get(sessionID); activityPending.delete(sessionID);
      if (pending) { activityAt.set(sessionID, Date.now()); void reportModel(sessionID, pending); }
    }, Math.max(1, ACTIVITY_MS - (now - last)));
    (timer as { unref?: () => void }).unref?.();
    activityTimers.set(sessionID, timer);
    return Promise.resolve();
  };

  const dropPendingActivity = (sessionID: string) => {
    const timer = activityTimers.get(sessionID); if (timer) clearTimeout(timer);
    activityTimers.delete(sessionID); activityPending.delete(sessionID);
  };
  /**
   * V22 §3.3: the admission a raw stream event provably belongs to. Deltas carry no durable seq, so the bound assistant id is the evidence;
   * without a bound id only a seq newer than this step's start counts. Everything else stays an anonymous heartbeat.
   */
  const ownerOf = (sessionID: string, messageID: unknown, seq: number | undefined): Admission | undefined => {
    const active = activeAdmission.get(sessionID);
    if (!active || !nonEmpty(messageID) || seq !== undefined && seq <= active.minDurableSeq) return undefined;
    if (active.assistantMessageID !== null) return active.assistantMessageID === messageID ? active : undefined;
    return active.hasStepStarted && seq !== undefined ? active : undefined;
  };
  /** First reasoning and first output of one attempt are reported at once; the activity throttle would merge them when they are close together. */
  const streamOutput = (sessionID: string, messageID: unknown, partType: string, phase: StreamPhase, seq: number | undefined): Promise<void> => {
    const owner = ownerOf(sessionID, messageID, seq);
    if (owner && !owner.phasesSent.has(phase)) {
      owner.phasesSent.add(phase);
      void reportModel(sessionID, { kind: 'stream_phase', phase, messageID, admitNo: owner.admitNo, attempt: owner.attempt });
    }
    return streamActivity(sessionID, messageID, partType, owner);
  };
  /** Same rule as the host tracker: only a higher number starts a new attempt, so the retry hook and its event count once. */
  const noteRetryAttempt = (sessionID: string, attempt: unknown) => {
    const active = activeAdmission.get(sessionID);
    if (!active) return;
    const next = typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : active.attempt + 1;
    if (next <= active.attempt) return;
    active.attempt = next; active.phasesSent.clear();
    dropPendingActivity(sessionID);
  };

  const decodeArgs = (name: string, input: unknown): unknown => Schema.decodeUnknownSync(schemas[name] as Schema.Codec<unknown, unknown>)(input);
  const argsDigest = (name: string, input: unknown) => sha256(canonicalJson(decodeArgs(name, input)));
  const pruneExpired = (now: number) => { for (const [key, call] of pendingCalls) if (now - call.createdAt > Math.max(PENDING_CALL_TTL_MS, call.timeoutMs)) pendingCalls.delete(key); };

  const tools: ManagedTool[] = options.tools.map(name => {
    const id = managedToolId(name);
    return {
      id, name: id, input: schemas[name]!,
      description: (descriptions[name] ?? `CTF managed ${name}. Use workspace-relative paths. The host supplies all identities, evidence references and budgets.`) +
        (name === 'job.run' && options.toolInventory ? ` Installed tools, versions and x86 usage (QEMU with sysroots) are listed in ${options.toolInventory}; read it with job.run before concluding a tool is missing. Nothing can be installed during the run.` +
          (options.toolSummary ? `\n${options.toolSummary}` : '') : ''),
      async execute(input: unknown, context: ToolCallContext) {
        // Synchronous single consumption before the first await: an error or disconnect never retries the same call.
        const key = callKey(context.sessionID, context.messageID, context.id);
        const mark = pendingCalls.get(key);
        pendingCalls.delete(key);
        let digest: string | undefined;
        try { digest = argsDigest(name, input); } catch { digest = undefined; }
        if (!mark || mark.tool !== id || mark.sessionID !== context.sessionID || digest === undefined || mark.argsDigest !== digest) throw new Error('denied: missing trusted call');
        const result = await control(context.sessionID, 'tool.execute', { tool: name, args: input, callID: context.id, messageID: context.messageID }, context.signal, mark.timeoutMs);
        if (name === 'workspace.view') {
          const view = result as { output?: unknown; attachments?: Array<{ url?: unknown; mime?: unknown; filename?: unknown }> } | null;
          if (!isPlainObject(view) || typeof view.output !== 'string' || (view.attachments !== undefined && !Array.isArray(view.attachments))) throw new Error('denied: control reply');
          const files: ToolContent[] = (view.attachments ?? []).map(a => {
            if (!isPlainObject(a) || typeof a.url !== 'string' || typeof a.mime !== 'string' || (a.filename !== undefined && typeof a.filename !== 'string')) throw new Error('denied: control reply');
            return { type: 'file', uri: a.url, mime: a.mime, ...(a.filename ? { name: a.filename as string } : {}) };
          });
          return { content: [{ type: 'text', text: view.output }, ...files] };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) ?? 'null' }] };
      }
    };
  });

  /** `execute.before`: argument check (no RPC, no reservation), host approval, then one trusted-call mark per composite key. */
  const onToolBefore = async (ev: ToolBeforeEvent): Promise<void> => {
    const name = byId.get(ev.tool);
    if (name === 'callback.create') {
      // 明確的 null 不當成省略；訊息只含固定短碼與固定句，不回顯輸入。
      const argCode = classifyCallbackCreateArgError(ev.input);
      if (argCode) throw new Error(`denied: argument. callback_arg=${argCode}: ${CALLBACK_ARG_HINTS[argCode]}`);
    } else if (name !== undefined && !Schema.is(schemas[name]!)(ev.input ?? {})) throw new Error('denied: argument');
    const key = name !== undefined ? callKey(ev.sessionID, ev.messageID, ev.id) : undefined;
    if (key !== undefined) {
      pruneExpired(Date.now());
      if (pendingCalls.has(key) || beforeInflight.has(key)) throw new Error('denied: duplicate call');
      beforeInflight.add(key);
    }
    const epoch = sessionEpoch.get(ev.sessionID) ?? 0;
    try {
      const approval = await control(ev.sessionID, 'tool.before', { tool: ev.tool, callID: ev.id, args: ev.input }) as { rpcTimeoutMs?: unknown; taskDescription?: unknown } | null;
      if ((ev.tool === 'subagent' || ev.tool === 'task') && isPlainObject(approval) && nonEmpty(approval.taskDescription) && isPlainObject(ev.input)) {
        (ev.input as JsonObject).description = approval.taskDescription; // the prompt stays as written
      }
      if (key === undefined || name === undefined) return;
      const timeoutMs = isPlainObject(approval) && approval.rpcTimeoutMs !== undefined ? approval.rpcTimeoutMs : options.requestTimeoutMs ?? 15000;
      if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 609000) throw new Error('denied: control reply');
      if ((sessionEpoch.get(ev.sessionID) ?? 0) !== epoch) throw new Error('denied: session stopped');
      pendingCalls.set(key, { sessionID: ev.sessionID, messageID: ev.messageID, callID: ev.id, tool: ev.tool, argsDigest: argsDigest(name, ev.input), timeoutMs, createdAt: Date.now() });
    } finally { if (key !== undefined) beforeInflight.delete(key); }
  };

  const onToolAfter = async (ev: ToolAfterEvent): Promise<void> => {
    pendingCalls.delete(callKey(ev.sessionID, ev.messageID, ev.id));
    if (ev.status === 'error') {
      if (ev.tool === 'subagent' || ev.tool === 'task') await control(ev.sessionID, 'task.event', { callID: ev.id, state: 'error', error: ev.error?.message });
      return;
    }
    const outputText = textOf(ev.result.content);
    const sources = [ev.result.metadata, ev.result.output].filter(isPlainObject);
    let childSession: string | undefined;
    for (const source of sources) {
      const ids = [source.sessionID, source.sessionId].filter(v => v !== undefined);
      if (ids.some(v => !nonEmpty(v)) || new Set(ids).size > 1) throw new Error('denied: conflicting session identity');
      if (ids.length) {
        if (childSession !== undefined && childSession !== ids[0]) throw new Error('denied: conflicting session identity');
        childSession = ids[0] as string;
      }
    }
    const metadata: JsonObject = {};
    for (const source of [...sources].reverse()) Object.assign(metadata, source);
    delete metadata.sessionId;
    if (childSession !== undefined) metadata.sessionID = childSession;
    const reply = await control(ev.sessionID, 'tool.after', { tool: ev.tool, callID: ev.id, metadata, output: outputText }) as { syncDisplay?: { decisionFacts?: DecisionFacts } } | null;
    const extra: ToolContent[] = [];
    if (isPlainObject(reply) && isPlainObject(reply.syncDisplay)) extra.push({ type: 'text', text: syncText(reply.syncDisplay as { decisionFacts?: DecisionFacts }) });
    const context = await appendContext(ev.sessionID, { placement: 'tool.execute.after', callID: ev.id });
    if (context) extra.push({ type: 'text', text: context });
    if (!extra.length) return;
    const current = ev.result.content;
    const base: ToolContent[] = typeof current === 'string' ? [{ type: 'text', text: current }] : Array.isArray(current) ? [...current] : [];
    ev.result = { ...ev.result, content: [...base, ...extra] };
  };

  const agentOf = async (sessionID: string): Promise<string | undefined> => {
    const cached = sessionAgents.get(sessionID);
    if (cached !== undefined) return cached;
    if (!deps.session) return undefined;
    const info = await deps.session.get({ sessionID });
    if (nonEmpty(info?.agent)) sessionAgents.set(sessionID, info.agent);
    return info?.agent;
  };

  const onPrompt = async (ev: PromptEvent): Promise<void> => {
    const original = ev.prompt.text; // before any suffix: this is what a compaction would otherwise drop
    const agent = await agentOf(ev.sessionID);
    const reply = await control(ev.sessionID, 'chat.message', { agent, messageID: ev.messageID, parts: [{ type: 'text', text: ev.prompt.text }] }) as { completionDisplays?: CompletionDisplay[] } | null;
    if (typeof original === 'string' && !isSubagentBackgroundResult(original)) lastDispatch.set(ev.sessionID, truncateUtf8(original, DISPATCH_ANCHOR_MAX_BYTES));
    const suffix: string[] = [];
    for (const fact of (isPlainObject(reply) && Array.isArray(reply.completionDisplays) ? reply.completionDisplays : [])) suffix.push(completionText(fact));
    const context = await appendContext(ev.sessionID, { placement: 'chat.message', messageID: ev.messageID });
    if (context) suffix.push(context);
    if (suffix.length) ev.prompt.text = [ev.prompt.text, ...suffix].join('\n\n');
  };

  const readCanonical = async (sessionID: string): Promise<CanonicalMessage[]> => {
    if (!deps.session) throw new Error('denied: canonical context unavailable');
    const listed = await deps.session.context({ sessionID });
    if (!Array.isArray(listed)) throw new Error('denied: canonical context unavailable');
    return listed.filter(isPlainObject) as unknown as CanonicalMessage[];
  };
  const latestPendingAssistantOf = (canonical: CanonicalMessage[]) =>
    [...canonical].reverse().find(m => m.type === 'assistant' && !finite(m.time?.completed));
  const digestOf = (canonical: CanonicalMessage[]) => sha256(canonical
    .filter(m => m.type !== 'assistant' || finite(m.time?.completed))
    .map(m => `${m.id}:${m.type}:${m.type === 'assistant' ? 'completed' : m.type === 'idle' ? String(m.outcome) : ''}`).join('\n'));

  /** Staged per (session, canonical id): accept once, project context once; concurrent callers share one attempt. */
  const processSynthetic = async (sessionID: string, agent: string, canonical: CanonicalMessage): Promise<SyntheticState> => {
    const stateKey = `${sessionID}\0${canonical.id}`;
    let state = syntheticStates.get(stateKey);
    if (!state) { state = { accepted: false, contextDone: false }; syntheticStates.set(stateKey, state); }
    while (state.inflight) await state.inflight.catch(() => undefined);
    if (state.accepted && state.contextDone) return state;
    const current = state;
    current.inflight = (async () => {
      if (!current.accepted) {
        const reply = await control(sessionID, 'chat.message', { agent, messageID: canonical.id, parts: [{ type: 'text', synthetic: true, text: canonical.text ?? '' }] }) as { completionDisplays?: CompletionDisplay[] } | null;
        current.displays = isPlainObject(reply) && Array.isArray(reply.completionDisplays) ? reply.completionDisplays : [];
        current.accepted = true;
      }
      if (!current.contextDone) {
        current.contextText = await appendContext(sessionID, { placement: 'chat.message', messageID: canonical.id });
        current.contextDone = true;
      }
    })();
    try { await current.inflight; } finally { current.inflight = undefined; }
    return current;
  };
  const withSuffix = (message: RequestMessageView, suffix: string): RequestMessageView => {
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [...message.content];
    const copy = Object.assign(Object.create(Object.getPrototypeOf(message) as object) as RequestMessageView, message);
    (copy as { content: unknown }).content = [...content, { type: 'text', text: suffix }];
    return copy;
  };

  /**
   * Background completion notices of one request (shared by `context` and `compaction`): 1-to-1, in order and exact text against the canonical
   * records; only canonical `synthetic` records are accepted, so user text that looks like a notice never is. Accepted notices get their
   * completion facts and context appended in `messages`; returns their ids for the admission RPC. A mismatch refuses the request.
   */
  const admitBackgroundNotices = async (sessionID: string, agent: string, canonical: CanonicalMessage[], messages: RequestMessageView[]): Promise<string[]> => {
    const marked = canonical.filter(m => (m.type === 'user' || m.type === 'synthetic') && isSubagentBackgroundResult(m.text));
    const requested = messages.map((m, index) => ({ m, index })).filter(({ m }) => m.role === 'user' && isSubagentBackgroundResult(textOf(m.content)));
    if (marked.length !== requested.length) throw new Error('denied: background result does not match the canonical context');
    const requestMessageIDs: string[] = [];
    for (let i = 0; i < marked.length; i++) {
      const record = marked[i]!, request = requested[i]!;
      if (textOf(request.m.content) !== record.text || !nonEmpty(record.id)) throw new Error('denied: background result does not match the canonical context');
      if (record.type !== 'synthetic') continue; // user text that looks like a notice is never admitted
      const state = await processSynthetic(sessionID, agent, record);
      const suffix = [...(state.displays ?? []).map(completionText), ...(state.contextText ? [state.contextText] : [])].join('\n\n');
      if (suffix) messages[request.index] = withSuffix(request.m, suffix);
      requestMessageIDs.push(record.id);
    }
    return requestMessageIDs;
  };

  /**
   * V20 §4.2: after a compaction the original dispatch and every earlier host projection are gone from the history; only the checkpoint remains.
   * For the latest completed compaction the host therefore re-presents, once per compaction id, the latest dispatch text plus a full projection
   * (visible version dropped first, so the projection cannot be answered as "unchanged"). The text is computed once and then appended verbatim to the
   * checkpoint message of every later request, so the request prefix stays stable. Missing checkpoint: refuse the request (fail closed).
   */
  const anchorCheckpoint = async (sessionID: string, canonical: CanonicalMessage[], messages: RequestMessageView[]): Promise<void> => {
    const latest = [...canonical].reverse().find(m => m.type === 'compaction' && m.status === 'completed' && nonEmpty(m.id));
    if (!latest) return;
    const key = `${sessionID}\0${latest.id}`;
    let state = anchorStates.get(key);
    if (!state) { state = {}; anchorStates.set(key, state); }
    while (state.inflight) await state.inflight.catch(() => undefined);
    const current = state;
    if (current.text === undefined) {
      current.inflight = (async () => {
        visibleContext.delete(sessionID);
        const projection = await appendContext(sessionID, { placement: 'chat.message', messageID: latest.id });
        const dispatch = lastDispatch.get(sessionID);
        current.text = ['[CTF host re-anchor after context compaction]',
          dispatch ? `Latest dispatch text of this session, verbatim${dispatch.truncated ? ` (cut to ${DISPATCH_ANCHOR_MAX_BYTES} of ${dispatch.bytes} bytes)` : ''}:\n${dispatch.text}` : 'No dispatch text is recorded for this session.',
          ...(projection ? [projection] : [])].join('\n\n');
        anchoredCompactions.set(sessionID, (anchoredCompactions.get(sessionID) ?? 0) + 1);
      })();
      try { await current.inflight; } finally { current.inflight = undefined; }
    }
    const index = messages.findIndex(m => m.role === 'user' && m.id === latest.id);
    if (index < 0) throw new Error('denied: compaction checkpoint is not in the request');
    messages[index] = withSuffix(messages[index]!, current.text!);
  };

  const onContext = async (ev: ContextEvent): Promise<void> => {
    const sessionID = ev.sessionID;
    // V19 A1: options and the engine maxTokens are read once, before the first await, so the observation and both clamps below use one
    // snapshot; a value changed while an RPC is pending never leaks in. Without an options object no limit can be applied: refuse before admission.
    const options: unknown = ev.options;
    if (!isOptionsObject(options)) throw new Error('denied: control reply');
    const rawMaxTokens = options.maxTokens;
    // A. Canonical list of this request.
    const canonical = await readCanonical(sessionID);
    const triggerMessageID = [...canonical].reverse().find(m => m.type === 'user' || m.type === 'synthetic')?.id;
    const contextDigest = digestOf(canonical);
    // B. Background completion notices (shared with the compaction hook), then the post-compaction re-anchor.
    const requestMessageIDs = await admitBackgroundNotices(sessionID, ev.agent, canonical, ev.messages);
    await anchorCheckpoint(sessionID, canonical, ev.messages);
    // C. Retry de-duplication: every identity field non-empty and from one source; otherwise a new model.call.
    const pr = pendingRetry.get(sessionID), active = activeAdmission.get(sessionID);
    const latestPendingAssistant = latestPendingAssistantOf(canonical);
    const retry = !!pr && !!active &&
      positiveInt(pr.admitNo) && pr.admitNo === active.admitNo &&
      nonEmpty(pr.assistantMessageID) && (
        (active.assistantMessageID === pr.assistantMessageID && active.scheduledAssistantID === pr.assistantMessageID && active.scheduledAttempt === pr.attempt) ||
        (latestPendingAssistant?.id === pr.assistantMessageID && latestPendingAssistant?.retry?.attempt === pr.attempt)) &&
      ev.agent === pr.agent && ev.model.providerID === pr.providerID && ev.model.id === pr.modelID &&
      triggerMessageID === pr.triggerMessageID && contextDigest === pr.contextDigest &&
      positiveInt(pr.maxOutputTokens);
    if (retry && pr) {
      // Same admission: no second model.call and no new observation; only the clamp is reapplied from this request's snapshot.
      pendingRetry.delete(sessionID);
      clampRequestMaxTokens(options, rawMaxTokens, pr.maxOutputTokens);
      return;
    }
    pendingRetry.delete(sessionID);
    // Appended context stays in history, so a denied/cancelled request keeps it pending until a request is admitted.
    const contextDeliveries = [...pendingContext.get(sessionID) ?? []];
    const admitted = await control(sessionID, 'model.call', { agent: ev.agent, provider: ev.model.providerID, model: ev.model.id, messageID: triggerMessageID, requestMessageIDs, contextDeliveries,
      requestKind: 'primary', ...observeRequestMaxTokens(options, rawMaxTokens) }) as { maxOutputTokens?: unknown; admitNo?: unknown } | null;
    if (!isPlainObject(admitted) || !positiveInt(admitted.maxOutputTokens) || !positiveInt(admitted.admitNo)) throw new Error('denied: control reply');
    const remaining = (pendingContext.get(sessionID) ?? []).filter(d => !contextDeliveries.includes(d));
    if (remaining.length) pendingContext.set(sessionID, remaining); else pendingContext.delete(sessionID);
    dropPendingActivity(sessionID);
    activeAdmission.set(sessionID, { admitNo: admitted.admitNo, maxOutputTokens: admitted.maxOutputTokens, agent: ev.agent, providerID: ev.model.providerID, modelID: ev.model.id,
      triggerMessageID, contextDigest, assistantMessageID: null, scheduledAssistantID: null, scheduledAttempt: null,
      minDurableSeq: lastDurableSeq.get(sessionID) ?? -1, hasStepStarted: false, stepTerminalObserved: false,
      attempt: 0, phasesSent: new Set() });
    clampRequestMaxTokens(options, rawMaxTokens, admitted.maxOutputTokens);
  };

  const onRetry = async (ev: RetryEvent): Promise<void> => {
    const status = statusOf(ev.error);
    void reportModel(ev.sessionID, { kind: 'retry_part', attempt: ev.attempt, ...(status !== undefined ? { statusCode: status } : {}), errorName: errorName(ev.error), hint: retryHint(ev.error?.message) });
    noteRetryAttempt(ev.sessionID, ev.attempt);
    const active = activeAdmission.get(ev.sessionID);
    if (ev.decision?.retry !== true || !active || active.agent !== ev.agent || active.providerID !== ev.model.providerID || active.modelID !== ev.model.id ||
      !positiveInt(active.admitNo) || !Number.isInteger(ev.attempt)) { pendingRetry.delete(ev.sessionID); return; }
    let assistantID: string | undefined = nonEmpty(active.assistantMessageID) ? active.assistantMessageID : undefined;
    if (assistantID === undefined && deps.session) {
      try { assistantID = latestPendingAssistantOf(await readCanonical(ev.sessionID))?.id; } catch { assistantID = undefined; }
    }
    if (!nonEmpty(assistantID)) { pendingRetry.delete(ev.sessionID); return; }
    pendingRetry.set(ev.sessionID, { admitNo: active.admitNo, assistantMessageID: assistantID, agent: ev.agent, providerID: ev.model.providerID, modelID: ev.model.id,
      attempt: ev.attempt, maxOutputTokens: active.maxOutputTokens, triggerMessageID: active.triggerMessageID, contextDigest: active.contextDigest });
  };

  const onTitle = async (): Promise<void> => { throw new Error('denied: auxiliary title disabled'); };
  const onGenerate = async (): Promise<void> => { throw new Error('denied: auxiliary generate disabled'); };
  const onCompaction = async (ev: CompactionEvent): Promise<void> => {
    if (!contextEnabled) throw new Error('denied: compaction disabled');
    // V19 A1: same entry snapshot as onContext. Compaction never enters activeAdmission/pendingRetry; a refused admission writes no limit.
    const options: unknown = ev.options;
    if (!isOptionsObject(options)) throw new Error('denied: control reply');
    const rawMaxTokens = options.maxTokens;
    // V20 §4.2: the same request preparation as `context`, so both requests share one prefix. Notices go first: their projection must be consumed
    // by this admission, and the `compacting` projection below then resets what this compaction replaces.
    const canonical = await readCanonical(ev.sessionID);
    const requestMessageIDs = await admitBackgroundNotices(ev.sessionID, ev.agent, canonical, ev.messages);
    await anchorCheckpoint(ev.sessionID, canonical, ev.messages);
    const projection = await control(ev.sessionID, 'context.prepare', { placement: 'compacting' }) as { text?: unknown } | null;
    if (isPlainObject(projection) && nonEmpty(projection.text)) ev.system.push({ type: 'text', text: projection.text });
    ev.system.push({ type: 'text', text: COMPACTION_RETENTION_RULES });
    // Same delivery semantics as `context`: appended context stays pending until a request is admitted, then exactly those deliveries are cleared.
    const contextDeliveries = [...pendingContext.get(ev.sessionID) ?? []];
    const admitted = await control(ev.sessionID, 'model.call', { agent: ev.agent, provider: ev.model.providerID, model: ev.model.id, requestMessageIDs, contextDeliveries,
      requestKind: 'compaction', ...observeRequestMaxTokens(options, rawMaxTokens) }) as { maxOutputTokens?: unknown } | null;
    if (!isPlainObject(admitted) || !positiveInt(admitted.maxOutputTokens)) throw new Error('denied: control reply');
    const remaining = (pendingContext.get(ev.sessionID) ?? []).filter(d => !contextDeliveries.includes(d));
    if (remaining.length) pendingContext.set(ev.sessionID, remaining); else pendingContext.delete(ev.sessionID);
    clampRequestMaxTokens(options, rawMaxTokens, admitted.maxOutputTokens);
  };

  /** Late terminal isolation (R2-04): true when the event cannot belong to the in-flight admission. */
  const lateForActive = (sessionID: string, seq: number | undefined, assistantMessageID?: unknown): boolean => {
    const active = activeAdmission.get(sessionID);
    if (!active) return false;
    if (assistantMessageID !== undefined && active.assistantMessageID !== null && assistantMessageID !== active.assistantMessageID) return true;
    if (seq !== undefined) return seq <= active.minDurableSeq || !active.hasStepStarted;
    return !active.hasStepStarted || !active.stepTerminalObserved;
  };
  const sendIdle = (sessionID: string): Promise<void> => {
    if (idleSent.has(sessionID)) return Promise.resolve();
    idleSent.add(sessionID);
    return reportModel(sessionID, { kind: 'status', status: 'idle' });
  };
  const clearSession = (sessionID: string) => {
    dropPrefixed(pendingCalls, sessionID); dropPrefixed(beforeInflight, sessionID); dropPrefixed(toolTrack, sessionID); dropPrefixed(syntheticStates, sessionID);
    dropPrefixed(anchorStates, sessionID); lastDispatch.delete(sessionID); anchoredCompactions.delete(sessionID); endedCompactions.delete(sessionID);
    pendingRetry.delete(sessionID); activeAdmission.delete(sessionID); visibleContext.delete(sessionID); pendingContext.delete(sessionID);
    lastDurableSeq.delete(sessionID); idleSent.delete(sessionID); sessionAgents.delete(sessionID);
    dropPendingActivity(sessionID); activityAt.delete(sessionID);
    bumpEpoch(sessionID);
  };

  const onEvent = (event: EngineEvent): Promise<void> => {
    const data = isPlainObject(event?.data) ? event.data : {};
    const sid = data.sessionID;
    if (!nonEmpty(sid)) return Promise.resolve();
    const seq = typeof event.durable?.seq === 'number' && Number.isFinite(event.durable.seq) ? event.durable.seq : undefined;
    const late = lateForActive(sid, seq, data.assistantMessageID);
    if (seq !== undefined) lastDurableSeq.set(sid, Math.max(lastDurableSeq.get(sid) ?? -1, seq));
    const mid = data.assistantMessageID;
    // V22 §3.3: an event naming the bound assistant is the current call's even without a seq; only other late events must not touch the new admission.
    const foreign = late && !(seq === undefined && nonEmpty(mid) && activeAdmission.get(sid)?.assistantMessageID === mid);
    const trackKey = `${sid}\0${String(mid)}\0${String(data.id)}`;
    switch (event.type) {
      case 'session.created': case 'session.agent.selected':
        if (nonEmpty(data.agent)) sessionAgents.set(sid, data.agent);
        return Promise.resolve();
      case 'session.deleted': clearSession(sid); return Promise.resolve();
      case 'session.compaction.started': return streamActivity(sid, undefined, 'compaction-started');
      case 'session.compaction.delta': return streamActivity(sid, undefined, 'compaction-delta');
      case 'session.compaction.ended': {
        // V20 §4.2: `ended` may arrive after the next `context` hook already re-anchored this compaction (new visible version). Each anchored
        // compaction cancels exactly one `ended`; only an `ended` that finds no anchor yet clears the visible version, as before.
        const ended = (endedCompactions.get(sid) ?? 0) + 1;
        endedCompactions.set(sid, ended);
        if ((anchoredCompactions.get(sid) ?? 0) < ended) visibleContext.delete(sid);
        // Facts only: the summary text never leaves the engine event.
        return reportModel(sid, { kind: 'compaction', status: 'ended', ...extractStepTokens(data.tokens) });
      }
      case 'session.compaction.failed': return reportModel(sid, { kind: 'compaction', status: 'failed', ...errorFacts(data.error), ...extractStepTokens(data.tokens) });
      case 'session.execution.started': idleSent.delete(sid); return Promise.resolve();
      case 'session.step.started': {
        const active = activeAdmission.get(sid);
        // A step that started before this admission must not bind its assistant id to it.
        if (active && (seq === undefined || seq > active.minDurableSeq)) {
          active.phasesSent.clear(); dropPendingActivity(sid);
          active.assistantMessageID = nonEmpty(mid) ? mid : null; active.hasStepStarted = true; active.stepTerminalObserved = false;
          active.minDurableSeq = Math.max(active.minDurableSeq, seq ?? active.minDurableSeq);
        }
        idleSent.delete(sid);
        void reportModel(sid, { kind: 'message', messageID: mid, ...(finite(data.started) ? { created: data.started } : {}) });
        return reportModel(sid, { kind: 'status', status: 'busy' });
      }
      case 'session.step.first-token': return streamActivity(sid, mid, 'first-token', ownerOf(sid, mid, seq));
      case 'session.text.delta': return streamOutput(sid, mid, 'delta', 'output', seq);
      case 'session.reasoning.delta': return streamOutput(sid, mid, 'reasoning', 'reasoning', seq);
      case 'session.tool.input.started':
        toolTrack.set(trackKey, { ...(toolTrack.get(trackKey) ?? {}), ...(nonEmpty(data.name) ? { name: data.name } : {}) });
        return streamOutput(sid, mid, 'tool-call-delta', 'output', seq);
      case 'session.tool.input.delta': case 'session.tool.input.ended': return streamOutput(sid, mid, 'tool-call-delta', 'output', seq);
      case 'session.step.ended': case 'session.step.failed': {
        if (!late && activeAdmission.has(sid)) { activeAdmission.get(sid)!.stepTerminalObserved = true; activeAdmission.delete(sid); pendingRetry.delete(sid); }
        const tokens = extractStepTokens(data.tokens);
        if (event.type === 'session.step.ended') return reportModel(sid, { kind: 'message', messageID: mid, ...(finite(event.created) ? { completed: event.created } : {}), ...(typeof data.finish === 'string' ? { finish: data.finish } : {}), ...tokens });
        const reported = reportModel(sid, { kind: 'message', messageID: mid, ...(finite(event.created) ? { completed: event.created } : {}), ...errorFacts(data.error), ...tokens });
        // The message fact names its own call; `session_error` names none and would fail whichever call is active now.
        if (foreign) return reported;
        return reportModel(sid, { kind: 'session_error', ...errorFacts(data.error) });
      }
      case 'session.retry.scheduled': {
        if (foreign) return Promise.resolve();
        noteRetryAttempt(sid, data.attempt);
        const active = activeAdmission.get(sid);
        if (active && !late && nonEmpty(mid) && (active.assistantMessageID === null || active.assistantMessageID === mid)) {
          active.scheduledAssistantID = mid; active.scheduledAttempt = typeof data.attempt === 'number' ? data.attempt : null;
          if (active.assistantMessageID === null) active.assistantMessageID = mid;
        }
        const error = isPlainObject(data.error) ? data.error : undefined;
        const status = statusOf(error);
        return reportModel(sid, { kind: 'status', status: 'retry', ...(nonEmpty(mid) ? { messageID: mid } : {}), ...(typeof data.attempt === 'number' ? { attempt: data.attempt } : {}),
          ...(finite(data.at) ? { next: data.at } : {}), ...(status !== undefined ? { statusCode: status } : {}), hint: retryHint(error?.message) });
      }
      case 'session.execution.succeeded': case 'session.execution.failed': case 'session.execution.interrupted': {
        if (late) return Promise.resolve();
        activeAdmission.delete(sid); pendingRetry.delete(sid); dropPendingActivity(sid);
        if (event.type !== 'session.execution.succeeded') { dropPrefixed(pendingCalls, sid); bumpEpoch(sid); }
        if (event.type === 'session.execution.failed') void reportModel(sid, { kind: 'session_error', ...errorFacts(data.error) });
        if (event.type === 'session.execution.interrupted') void reportModel(sid, { kind: 'session_error', errorName: 'MessageAbortedError', ...(typeof data.reason === 'string' ? { reason: data.reason } : {}) });
        return sendIdle(sid);
      }
      case 'session.idle':
        if (late) return Promise.resolve();
        return sendIdle(sid);
      case 'session.tool.called': {
        const track = { ...(toolTrack.get(trackKey) ?? {}), ...(data.input !== undefined ? { input: data.input } : {}) };
        toolTrack.set(trackKey, track);
        if (!nonEmpty(track.name)) return Promise.resolve();
        return enqueue(sid, 'process.event', { part: { type: 'tool', sessionID: sid, messageID: mid, callID: data.id, tool: track.name,
          state: { status: 'running', ...(track.input !== undefined ? { input: track.input } : {}) } } });
      }
      case 'session.tool.success': case 'session.tool.failed': {
        const track = toolTrack.get(trackKey);
        toolTrack.delete(trackKey);
        const name = track?.name;
        if (!nonEmpty(name)) return Promise.resolve(); // never guess a tool name, never send output without one
        const input = track?.input;
        if (event.type === 'session.tool.success') {
          return enqueue(sid, 'process.event', { part: { type: 'tool', sessionID: sid, messageID: mid, callID: data.id, tool: name,
            state: { status: 'completed', ...(input !== undefined ? { input } : {}), ...(!name.startsWith('ctf_') ? { output: textOf(data.content) } : {}) } } });
        }
        const message = isPlainObject(data.error) && typeof data.error.message === 'string' ? data.error.message : 'tool error';
        const sent = enqueue(sid, 'process.event', { part: { type: 'tool', sessionID: sid, messageID: mid, callID: data.id, tool: name,
          state: { status: 'error', ...(input !== undefined ? { input } : {}), error: message } } });
        if (name === 'subagent' || name === 'task') return enqueue(sid, 'task.event', { callID: data.id, state: 'error', error: message });
        return sent;
      }
      default: return Promise.resolve();
    }
  };

  const dispose = () => {
    for (const timer of activityTimers.values()) clearTimeout(timer);
    for (const map of [activityTimers, activityPending, activityAt, visibleContext, pendingContext, pendingCalls, sessionEpoch, sessionAgents,
      activeAdmission, pendingRetry, lastDurableSeq, toolTrack, syntheticStates, chains, lastDispatch, anchorStates, anchoredCompactions, endedCompactions] as Array<Map<string, unknown>>) map.clear();
    beforeInflight.clear(); idleSent.clear();
  };

  return { tools, onToolBefore, onToolAfter, onPrompt, onContext, onCompaction, onRetry, onTitle, onGenerate, onEvent, dispose,
    /** Read-only views for contract tests. */
    inspect: { pendingCalls: pendingCalls as ReadonlyMap<string, PendingCall>, activeAdmission: activeAdmission as ReadonlyMap<string, Admission>,
      pendingRetry: pendingRetry as ReadonlyMap<string, PendingRetry>, pendingContext: pendingContext as ReadonlyMap<string, Delivery[]>,
      lastDurableSeq: lastDurableSeq as ReadonlyMap<string, number> } };
}
export type CtfAgentController = ReturnType<typeof createCtfAgentController>;
