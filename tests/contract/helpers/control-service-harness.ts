import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import { ControlService, type ControlOptions, type RunBudget } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import type { TempCleanup } from './temp-cleanup.js';

/**
 * Typed, per-case ControlService fixture for the V17 ControlService / Dispatch / Launch / Model contract tests (§4).
 * `temp` is the caller's per-case cleanup registry; nothing here is module-level or shared between cases, and every
 * resource (store, service, temp dirs) is registered there. Options are forwarded only when the caller sets them, so
 * omitted options, explicit false, no store and unbound sessions keep their observable meanings. Direct binding
 * injection (`bindDirect`) is deliberately separate from the formal dispatch path (`dispatch`); nothing here asserts,
 * swallows a refusal or supplies a default that could let a negative case pass.
 */

export const CONTEXT_HEADER = '[CTF investigation context]\n';
export const messageOf = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message);
export const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** Parses a `context.prepare` payload after its fixed header; a missing header is an error, never an empty pass. */
export function parseContext(text: string): any {
  if (!text.startsWith(CONTEXT_HEADER)) throw new Error(`context payload missing fixed header: ${JSON.stringify(text.slice(0, 40))}`);
  return JSON.parse(text.slice(CONTEXT_HEADER.length));
}

export type HarnessTarget = string | Record<string, unknown>;
export type HarnessIdentity = { parentID?: string; agent?: string; title?: string };

export interface HarnessChallengeSpec {
  id: string;
  title?: string | null;
  target?: HarnessTarget | null;
  extraTargets?: HarnessTarget[];
  reachability?: unknown;
  materials?: unknown[];
  /** Written below the challenge materials directory before the service starts. */
  files?: Record<string, string | Buffer>;
  statement?: string;
  /** Overrides the default `<dir>/<layout>/<id>/materials` path. */
  materialsDir?: string;
}

export interface ControlHarnessOptions {
  /** Optional pre-created directory (for callers that need realpathSync or prepareRun output); else a fresh temp dir. */
  dir?: string;
  runId?: string;
  budget: RunBudget;
  /** `root`: `<dir>/<id>/materials`; `workspace`: `<dir>/workspace/<id>/materials`. Ignored for function challenges. */
  challengeLayout?: 'root' | 'workspace';
  challenges?: HarnessChallengeSpec[] | ((dir: string) => NonNullable<ControlOptions['challenges']>);
  /** Omitted/false runs without an ExperienceStore; an object creates one with these redactions. */
  store?: false | { redactions?: string[] };
  expiresAt?: number;
  expiresInMs?: number;
  workdir?: string;
  skillRoot?: string;
  redactions?: readonly string[];
  disabledRoles?: ControlOptions['disabledRoles'];
  deployment?: ControlOptions['deployment'];
  callbackBackend?: ControlOptions['callbackBackend'];
  callbackToken?: string;
  createHttpTools?: ControlOptions['createHttpTools'];
  context?: ControlOptions['context'];
  completionJudges?: ControlOptions['completionJudges'];
  isolationNoticeAckMs?: number;
  isolationWakeTimeoutMs?: number;
  maxConcurrentSolversPerChallenge?: number;
  onAudit?: ControlOptions['onAudit'];
  targetClock?: ControlOptions['targetClock'];
  targetProbe?: ControlOptions['targetProbe'];
  httpMonotonicNow?: ControlOptions['httpMonotonicNow'];
  toolImage?: ControlOptions['toolImage'];
  toolMounts?: ControlOptions['toolMounts'];
  toolEnv?: ControlOptions['toolEnv'];
  effectiveAllowedModels?: ControlOptions['effectiveAllowedModels'];
  modelContextLimits?: ControlOptions['modelContextLimits'];
  /** Default true; false leaves root unbound for a negative case that needs it. */
  bindRoot?: boolean;
  client?: {
    get?: (input: { sessionID: string }) => Promise<{ data: any }>;
    messages?: (input: { sessionID: string }) => Promise<{ data: any }>;
    children?: (input?: { sessionID: string }) => Promise<{ data: any }>;
    abort?: (input: { sessionID: string }) => Promise<{ data: any }>;
    /** Omitted means the client has no `promptAsync` method at all (an observable negative-path difference). */
    promptAsync?: (input: any, opts?: any) => Promise<unknown>;
  };
}

/**
 * `tests/contract` 唯一直接呼叫建構子的地方。刻意不補任何預設值：建構拒絕、缺省選項與自訂 client 的案例靠「沒給就是沒給」成立，
 * 補了預設值會讓負向測試誤過。
 */
export const buildControlService = (options: ControlOptions): ControlService => new ControlService(options);

const normalizeTarget = (target: HarnessTarget | null | undefined) => {
  if (target === undefined || target === null) return null;
  if (typeof target !== 'string') return target;
  const url = new URL(target);
  return { protocol: 'http' as const, url: target, host: url.hostname, port: Number(url.port) };
};

export function createControlHarness(temp: TempCleanup, options: ControlHarnessOptions) {
  const dir = options.dir ?? temp.tempDir('control-harness-');
  const workdir = options.workdir ?? join(dir, 'opencode');
  const skillRoot = options.skillRoot ?? join(workdir, 'config', 'opencode', 'skills');
  mkdirSync(workdir, { recursive: true });
  mkdirSync(skillRoot, { recursive: true });

  const layout = options.challengeLayout ?? 'root';
  const challenges = typeof options.challenges === 'function'
    ? options.challenges(dir)
    : options.challenges?.map(spec => {
        const materialsDir = spec.materialsDir ?? join(dir, layout === 'workspace' ? 'workspace' : '', spec.id, 'materials');
        mkdirSync(materialsDir, { recursive: true });
        for (const [name, content] of Object.entries(spec.files ?? {})) {
          const path = join(materialsDir, name);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, content);
        }
        if (spec.statement !== undefined) writeFileSync(join(materialsDir, 'statement.md'), spec.statement);
        return {
          id: spec.id,
          title: spec.title ?? null,
          target: normalizeTarget(spec.target),
          ...(spec.extraTargets !== undefined ? { extraTargets: spec.extraTargets.map(normalizeTarget) } : {}),
          reachability: spec.reachability ?? null,
          materials: spec.materials ?? [],
          materialsDir
        };
      });

  const store = options.store && typeof options.store === 'object'
    ? new ExperienceStore(join(dir, 'experience.sqlite'), options.store.redactions)
    : undefined;
  if (store) temp.register(() => store.close());

  const identities = new Map<string, HarnessIdentity>();
  const tasks: Array<{ callID: string; child: string }> = [];
  const recordTask = (callID: string, child: string) => { tasks.push({ callID, child }); };
  const setIdentity = (sessionID: string, agent?: string, parentID = 'root') => {
    identities.set(sessionID, { ...(parentID !== undefined ? { parentID } : {}), ...(agent !== undefined ? { agent } : {}) });
  };

  const abort = vi.fn(options.client?.abort ?? (async () => ({ data: true })));
  const promptAsync = options.client?.promptAsync ? vi.fn(options.client.promptAsync) : undefined;
  const client = {
    session: {
      get: options.client?.get ?? (async ({ sessionID }: { sessionID: string }) => ({
        data: { id: sessionID, ...(identities.get(sessionID) ?? {}) }
      })),
      messages: options.client?.messages ?? (async ({ sessionID }: { sessionID: string }) => ({
        data: sessionID === 'root'
          ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' },
              parts: tasks.map(t => ({ type: 'tool', tool: 'task', callID: t.callID, state: { metadata: { sessionId: t.child } } })) }]
          : []
      })),
      children: options.client?.children ?? (async () => ({ data: [] })),
      abort,
      ...(promptAsync ? { promptAsync } : {})
    }
  };

  const expiresAt = options.expiresAt ?? Date.now() + (options.expiresInMs ?? 3_600_000);
  const serviceOptions = {
    client: client as never,
    budget: options.budget,
    expiresAt,
    workdir,
    skillRoot,
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    ...(challenges !== undefined ? { challenges: challenges as never } : {}),
    ...(store ? { experienceStore: store } : {}),
    ...(options.redactions !== undefined ? { redactions: options.redactions } : {}),
    ...(options.disabledRoles !== undefined ? { disabledRoles: options.disabledRoles } : {}),
    ...(options.deployment !== undefined ? { deployment: options.deployment } : {}),
    ...(options.callbackBackend !== undefined ? { callbackBackend: options.callbackBackend } : {}),
    ...(options.callbackToken !== undefined ? { callbackToken: options.callbackToken } : {}),
    ...(options.createHttpTools !== undefined ? { createHttpTools: options.createHttpTools } : {}),
    ...(options.context !== undefined ? { context: options.context } : {}),
    ...(options.completionJudges !== undefined ? { completionJudges: options.completionJudges } : {}),
    ...(options.isolationNoticeAckMs !== undefined ? { isolationNoticeAckMs: options.isolationNoticeAckMs } : {}),
    ...(options.isolationWakeTimeoutMs !== undefined ? { isolationWakeTimeoutMs: options.isolationWakeTimeoutMs } : {}),
    ...(options.maxConcurrentSolversPerChallenge !== undefined ? { maxConcurrentSolversPerChallenge: options.maxConcurrentSolversPerChallenge } : {}),
    ...(options.onAudit !== undefined ? { onAudit: options.onAudit } : {}),
    ...(options.targetClock !== undefined ? { targetClock: options.targetClock } : {}),
    ...(options.targetProbe !== undefined ? { targetProbe: options.targetProbe } : {}),
    ...(options.httpMonotonicNow !== undefined ? { httpMonotonicNow: options.httpMonotonicNow } : {}),
    ...(options.toolImage !== undefined ? { toolImage: options.toolImage } : {}),
    ...(options.toolMounts !== undefined ? { toolMounts: options.toolMounts } : {}),
    ...(options.toolEnv !== undefined ? { toolEnv: options.toolEnv } : {}),
    ...(options.effectiveAllowedModels !== undefined ? { effectiveAllowedModels: options.effectiveAllowedModels } : {}),
    ...(options.modelContextLimits !== undefined ? { modelContextLimits: options.modelContextLimits } : {})
  } satisfies ControlOptions;
  const service = buildControlService(serviceOptions);
  temp.register(() => service.stopAll('test end'));
  if (options.bindRoot !== false) service.bindRoot('root');

  let seq = 0;
  const managedId = (tool: string) => tool.startsWith('ctf_') ? tool : `ctf_${tool.replaceAll('.', '_')}`;
  const execute = (sessionID: string, tool: string, args: object = {}, extra: { callID?: string; messageID?: string } = {}) =>
    service.handle(sessionID, 'tool.execute', {
      tool, args, callID: extra.callID ?? `c${++seq}`,
      ...(extra.messageID !== undefined ? { messageID: extra.messageID } : {})
    }) as Promise<any>;
  const before = (sessionID: string, tool: string, args: object = {}, extra: { callID?: string; messageID?: string } = {}) =>
    service.handle(sessionID, 'tool.before', {
      tool, args, callID: extra.callID ?? `b${++seq}`,
      ...(extra.messageID !== undefined ? { messageID: extra.messageID } : {})
    }) as Promise<any>;
  const check = (sessionID: string, tool: string, args: object = {}, extra: { callID?: string; messageID?: string } = {}) =>
    before(sessionID, managedId(tool), args, extra);
  const call = async (sessionID: string, tool: string, args: object = {}, extra: { callID?: string; messageID?: string } = {}) => {
    const callID = extra.callID ?? `t${++seq}`;
    await before(sessionID, managedId(tool), args, { ...extra, callID });
    return execute(sessionID, tool, args, { ...extra, callID });
  };
  const assign = (role: string, challenge: string | undefined = 'X', extra: { sessionID?: string; version?: string; callID?: string } = {}) =>
    execute(extra.sessionID ?? 'root', 'challenge.assign', {
      role,
      ...(challenge !== undefined ? { challenge } : {}),
      ...(extra.version !== undefined ? { version: extra.version } : {})
    }, extra.callID !== undefined ? { callID: extra.callID } : {});
  const prepare = (sessionID: string, input: Record<string, unknown>) =>
    service.handle(sessionID, 'context.prepare', input) as Promise<any>;
  const execution = (child: string) => service.executionSnapshot().filter(e => e.childID === child).at(-1)!;

  /** Formal dispatch: optional assign, task tool.before (and optional tool.after), child first chat.message. */
  const dispatch = async (child: string, opts: {
    role?: string;
    challenge?: string;
    version?: string;
    background?: boolean;
    resume?: boolean;
    prompt?: string;
    callID?: string;
    messageID?: string;
    toolAfter?: boolean;
    taskArgs?: Record<string, unknown>;
  } = {}) => {
    const { role = 'domain-solver', challenge, version, background = true, resume = false, prompt, toolAfter = false } = opts;
    const callID = opts.callID ?? `dispatch-${++seq}`;
    setIdentity(child, role);
    recordTask(callID, child);
    if (challenge !== undefined && !resume) await assign(role, challenge, version !== undefined ? { version } : {});
    await before('root', 'task', {
      subagent_type: role,
      background,
      ...(resume ? { task_id: child } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(opts.taskArgs ?? {})
    }, { callID });
    if (toolAfter) await service.handle('root', 'tool.after', { tool: 'task', callID, metadata: { sessionId: child }, output: 'running' });
    await service.handle(child, 'chat.message', { agent: role, ...(opts.messageID !== undefined ? { messageID: opts.messageID } : {}) });
    return execution(child).ref;
  };

  /** Direct binding injection without any dispatch call or execution record. */
  const bindDirect = (sessionID: string, role: string, challengeId?: string) => {
    setIdentity(sessionID, role);
    service.bindings.set(sessionID, {
      sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 600_000,
      state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {})
    } as never);
  };

  return {
    dir, workdir, skillRoot, store, service, client, abort, promptAsync, identities, options: serviceOptions,
    challenges, recordTask, setIdentity, execute, before, check, call, assign, prepare, dispatch, bindDirect, execution,
    messageOf, jsonBytes
  };
}

export type ControlHarness = ReturnType<typeof createControlHarness>;

/** `context.prepare` on a ControlService built elsewhere. */
export const prepareContext = (service: ControlService, session: string, input: Record<string, unknown>) =>
  service.handle(session, 'context.prepare', input) as Promise<any>;

/** Parses a `context.prepare` result; a result without text or without the fixed header is an error, never a pass. */
export function parseResult(res: any): any {
  if (typeof res?.text !== 'string') throw new Error(`context.prepare result has no text: ${JSON.stringify(res)?.slice(0, 80)}`);
  return parseContext(res.text);
}
