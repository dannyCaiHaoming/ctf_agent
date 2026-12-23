// Role and tool capability tables, fixed hints and the denial contract (ControlDenied). Bottom layer: imports no other control/ file.
import { isDeepStrictEqual } from 'node:util';
import { INTAKE_TOOLS, IntakeRefused, checkMaterialPath, findChallenge } from '../intake-tools.js';
import type { PreparedChallenge } from '../run-prep.js';
import type { HttpTransportDiagnostics } from '../http-tools.js';
import { MAX_CALLBACKS_CREATED_PER_CHALLENGE, MAX_CALLBACKS_CREATED_PER_RUN, MAX_CALLBACKS_CREATED_PER_SESSION, MAX_CALLBACKS_PER_CHALLENGE, MAX_CALLBACKS_PER_RUN, MAX_CALLBACKS_PER_SESSION, type CallbackArgCode } from '../callback-tools.js';
export const ROLES = ['coordinator', 'intake', 'recon', 'reference', 'strategy', 'domain-solver', 'engineer', 'verifier', 'recovery-critic', 'static-analyst'] as const;
export type Role = typeof ROLES[number];
/** Role-compression design §2: product roles disabled by product config; still parseable for history, never authorizable. */
export const PRODUCT_DISABLED_ROLES = ['intake', 'recon', 'reference', 'strategy', 'engineer'] as const satisfies readonly Role[];
export const PROCESS_CLOSURE_TOOLS=['read','skill','package.read','workspace.list','workspace.read','workspace.search','workspace.view','workspace.diff','workspace.write','job.read','job.cancel','artifact.publish','artifact.read','recon.read','recon.note','experience.read'];
export const CHALLENGE_ROLES: readonly Role[] = ['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst'];
/** V14: roles whose calls enter the shared investigation history. The static-analyst never writes there, nor has payloads auto-published. */
export const PROCESS_RECORDING_ROLES: readonly Role[] = ['recon', 'domain-solver', 'engineer', 'verifier'];
/** V14: every managed solver tool of the read-only static-analyst; all others are refused whatever the product config grants. */
export const STATIC_ANALYST_TOOLS: readonly string[] = ['workspace.list', 'workspace.read', 'workspace.search', 'workspace.view', 'workspace.diff', 'artifact.read'];
export const STATIC_ANALYST_DEFAULT_MAX_CALLS = 12;
export const STATIC_ANALYST_CAP_EXHAUSTED = 'static_analyst_model_calls_exhausted';
/** V12-2: local stop reason of a domain-solver execution that used up its post-closure admissions. */
export const SOLVER_CLOSURE_GRACE_EXHAUSTED = 'solver_closure_grace_exhausted';
export const isRole = (value: unknown): value is Role => typeof value === 'string' && (ROLES as readonly string[]).includes(value);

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

/** Managed intake tools (E design section 4): OpenCode reports them under their plugin ids, the plugin executes them under their names. */
export const INTAKE_BY_ID = new Map(INTAKE_TOOLS.map(name => [`ctf_${name.replaceAll('.', '_')}`, name]));

/** C design section 3.2: fixed, static hints for codes whose only audience already holds the matching capability
 * (checkSolver gates `workspace.*`/`artifact.*` to CHALLENGE_ROLES before these codes can be thrown), so one
 * role-independent sentence is always accurate. `read path` is native `read`, granted to every role including
 * ones with no workspace access at all, so its hint is computed per role in `checkReadPath` instead (passed
 * through the `hint` constructor argument, the same mechanism `dispatch` already uses for a role-dependent but
 * still-safe, non-dynamic sentence). */
/** Session active-limit hint; ControlService renders it with the cap actually in force for the run. */
export function callbackSessionActiveHint(limit: number): string {
  return `this session already has ${limit} open passive callback channels; read and callback.close one you no longer need before creating another.`;
}
const FIXED_HINTS: Record<string, string> = {
  'workspace path': 'path must be root-qualified: materials/..., work/..., published/<ref>.bin, or callbacks/... (read-only, only when passive callbacks are configured); omit path to list the roots. A path through a regular file (such as an archive) is refused: extract it into work/ first.',
  'http rate': 'the per-target rate limit refused this HTTP hop before it was sent. Earlier hops may already have been sent.',
  'http run total': 'this run has used up its total of HTTP hops to targets. No further hop can be sent.',
  'tls verification failed': 'TLS certificate verification failed for this target origin; do not treat this as connection refused or port closed.',
  'callback unconfigured': 'passive callback reception is not configured for this run; continue with direct http.request or mark missing OOB reception as an environment gap.',
  'callback prohibited': 'passive callback reception is prohibited by the current deployment policy.',
  'callback session active limit': callbackSessionActiveHint(MAX_CALLBACKS_PER_SESSION),
  'callback challenge active limit': `this challenge already has ${MAX_CALLBACKS_PER_CHALLENGE} open passive callback channels across its sessions; close one before creating another.`,
  'callback run active limit': `this run already has ${MAX_CALLBACKS_PER_RUN} open passive callback channels; close one before creating another.`,
  'callback session total limit': `this session has created its total of ${MAX_CALLBACKS_CREATED_PER_SESSION} passive callback channels; closing channels does not restore this allowance. Reuse an open channel.`,
  'callback challenge total limit': `this challenge has created its total of ${MAX_CALLBACKS_CREATED_PER_CHALLENGE} passive callback channels; closing channels does not restore this allowance. Reuse an open channel.`,
  'callback run total limit': `this run has created its total of ${MAX_CALLBACKS_CREATED_PER_RUN} passive callback channels; closing channels does not restore this allowance. Reuse an open channel.`,
  'callback tcp port in use': 'the configured fixed callback TCP port is held by another open TCP channel; close it or use an http channel.',
  'native arguments': 'two spellings of one argument disagree (agent/subagent_type, sessionID/task_id, path/filePath, id/name); pass only one.',
  'model not allowed': 'the requested provider/model is not admitted by this run configuration.',
  'job exploration limit': 'no job.run is left for this execution (the run keeps its remaining jobs for verification, or this execution used its job limit); http, callback and workspace tools stay available: publish results and hand back.',
  'artifact source': 'ref must be a value actually returned by a prior artifact.publish (or package.publish) call in this run and challenge; a ref-looking string written in a note, handoff or your own reasoning is not one.',
};
/** Model-visible, per-role `read path` hints (C design section 3.2 item 1). Roles outside this set have no
 * `workspace.*` grant at all (see `product/opencode/opencode.json`): pointing them at `workspace.read` would be
 * wrong advice, so they get a different fixed sentence instead. */
export const READ_PATH_HINT_WORKSPACE = 'read is limited to the Skill directory; for materials/work/published use workspace.read (or workspace.list/workspace.search/workspace.view) with a path rooted at materials/, work/ or published/.';
export const READ_PATH_HINT_NO_WORKSPACE = 'read is limited to the Skill directory; your role has no workspace.* grant and no other file access to materials/work/published.';

/** V9-3: fixed hint of a Recovery Critic `artifact.read` whose ref is an http/job resource of this run instead of a published artifact. */
export const CRITIC_UNPUBLISHED_RESOURCE_HINT = 'ref is an unpublished http/job resource, not a published artifact; recovery-critic artifact.read only reads published artifact refs (artifact.publish).';

/** V14: the one refusal of a Recovery Critic `artifact.read` while settled-output reads are on. Every failure gets this same text, so it tells nothing about which refs exist. */
export const CRITIC_SETTLED_READ_GENERIC_HINT = 'the request does not name output that recovery-critic can read in this run. Pass a published ref, or a cleanly settled http/job resource with its challenge (and stream stdout or stderr for a job); pass nextCursor unchanged.';

/**
 * V22 §4.5：`callback.create` 參數錯誤的封閉固定句，絕不含原始輸入。外掛層對形狀錯誤使用同一批句子
 * （apps/opencode-plugin/src/facts.ts），兩邊由契約測試核對一致。
 */
export const CALLBACK_ARG_HINTS: Readonly<Record<CallbackArgCode, string>> = Object.freeze({
  unknown_key: 'only protocol, label, responses, tcp_framing, http_response and http_routes are accepted.',
  invalid_shape: 'arguments must be one plain object; omit them for a default http channel.',
  invalid_protocol: 'protocol must be http or tcp.',
  invalid_label: 'label must be a string of at most 120 characters without NUL.',
  responses_require_tcp: 'responses needs protocol tcp.',
  responses_bounds: 'responses must be 1-8 base64 strings, each at most 8 KiB decoded, at most 32 KiB decoded in total.',
  responses_base64: 'every responses item must be base64 that decodes to at least one byte.',
  tcp_framing_requires_responses: 'tcp_framing needs responses on a tcp channel.',
  tcp_framing_mode_fields: 'tcp_framing takes mode chunk, delimiter or byte_count, boolean send_first_on_connect and close_after_last, delimiter_base64 (1-16 bytes) only with delimiter, frame_bytes (1-8192) only with byte_count.',
  http_static_requires_http: 'http_response and http_routes need protocol http.',
  http_static_mutually_exclusive: 'give http_response or http_routes, not both.',
  http_response_fields: 'http_response takes only status (200 or 404), a valid content_type and the required canonical body_base64 (at most 64 KiB decoded).',
  http_routes_fields: 'http_routes takes 1-8 items with a unique plain path starting with /, status (200 or 404), a valid content_type and the required canonical body_base64 (at most 64 KiB decoded in total).'
});
/** 模型可見的固定提示，接在 `denied: argument. ` 之後。 */
export const callbackArgHint = (code: CallbackArgCode): string => `callback_arg=${code}: ${CALLBACK_ARG_HINTS[code]}`;

/** V8 §2.2: closed enum and integers of one failed hop; never request or response content. */
export const transportHint = (d: HttpTransportDiagnostics) =>
  `phase=${d.phase} durationMs=${d.durationMs} bytesReceived=${d.bytesReceived}${d.statusCode !== undefined ? ` status=${d.statusCode}` : ''}`;

export class ControlDenied extends Error {
  /** Model-visible message; `dispatch` and `read path` denials carry only their hard-coded reason (+ fixed hint),
   * never dynamic detail; `connection reset` adds only the transport phase and counters. Audit keeps the bare form in `auditMessage`. */
  readonly auditMessage: string;
  /** V14: closed class of the fixed code, for audit statistics only; never derived from `detail` and never shown to a model. */
  readonly category: DenialCategory;
  constructor(code: string, readonly detail?: string, hint?: string) {
    const bare = code === 'budget' ? 'budget denied' : `denied: ${code}`;
    const fixedHint = FIXED_HINTS[code];
    super(code === 'dispatch' && detail ? `${bare}: ${detail}${hint ? `. ${hint}` : ''}`
      : (code === 'read path' || code === 'connection refused' || code === 'connection reset' || code === 'callback session active limit' || code === 'artifact source' || code === 'workspace path' || code === 'argument') && hint ? `${bare}. ${hint}`
      : fixedHint ? `${bare}. ${fixedHint}` : bare);
    this.auditMessage = bare;
    this.category = DENIAL_CATEGORY_BY_CODE.get(code) ?? 'other';
  }
}

export type DenialCategory = 'policy' | 'closure' | 'budget' | 'dispatch' | 'validation' | 'artifact_source' | 'transport' | 'state' | 'other';

export const SOLVER_TOOLS = ['workspace.list', 'workspace.read', 'workspace.search', 'workspace.view', 'workspace.diff', 'workspace.write', 'http.request', 'http.batch', 'callback.create', 'callback.poll', 'callback.close', 'job.run', 'job.read', 'job.cancel', 'artifact.publish', 'artifact.read', 'package.publish', 'package.read', 'package.prepare', 'verification.report'];
export const EXPERIENCE_TOOLS = ['recon.note','recon.read','experience.search','experience.read'] as const;
export const PROGRESS_TOOLS = ['progress.read', 'progress.note'] as const;
export const MANAGED_TOOLS = [...INTAKE_TOOLS, 'challenge.assign', 'challenge.unassign', 'task.stop', 'verification.read', 'completion.request', ...PROGRESS_TOOLS, ...EXPERIENCE_TOOLS, ...SOLVER_TOOLS];
/** Tools a domain-solver in closure may no longer start: new exploration only. Publication, workbook, reads and cancellation stay usable. */
export const SOLVER_CLOSURE_DENIED = ['http.request', 'http.batch', 'job.run', 'callback.create'];
export const SOLVER_CLOSURE_DENIAL = 'solver closure: exploration disabled — publish needed materials, update workbook, and hand back to Coordinator';
export const SOLVER_CLOSURE_GRACE_DENIAL = 'solver closure: grace budget exhausted';
export const STATIC_ANALYST_CAP_DENIAL = 'static-analyst: model-call budget exhausted';
export const RECON_EXHAUSTED_DENIAL = 'recon closure: model-call budget exhausted';
export const RECON_CLOSURE_DENIAL = 'recon closure: exploration disabled — publish needed materials and hand off';
export const ASYNC_JOBS_DENIAL = 'async jobs disabled';
/** G §4.6: most items of one `http.batch`. */
export const HTTP_BATCH_MAX = 8;
/** V18 WP-P1: refusal of a job.run beyond the exploration share (Verifier reserve) or the per-execution job limit. */
export const JOB_EXPLORATION_LIMIT = 'job exploration limit';
export const isAsyncJob = (name: string, args: Record<string, unknown>): boolean => name === 'job.run' && args.wait_ms !== undefined && args.completion !== 'terminal';
/** V14: exact fixed codes only; a code not listed (including refusals with a composed text) is `other`. */
const DENIAL_CATEGORY_BY_CODE: ReadonlyMap<string, DenialCategory> = new Map(Object.entries({
  budget: ['budget', 'job limit; remainingJobs=0', JOB_EXPLORATION_LIMIT, 'http run total', 'http rate', 'http limit', 'http body pacing concurrency', STATIC_ANALYST_CAP_DENIAL,
    'callback session active limit', 'callback challenge active limit', 'callback run active limit', 'callback session total limit', 'callback challenge total limit', 'callback run total limit'],
  closure: [SOLVER_CLOSURE_DENIAL, SOLVER_CLOSURE_GRACE_DENIAL, RECON_EXHAUSTED_DENIAL, RECON_CLOSURE_DENIAL],
  dispatch: ['dispatch'],
  artifact_source: ['artifact source'],
  policy: ['tool not permitted', 'model not allowed', 'read path', 'workspace path', 'http batch disabled', 'http body pacing disabled', 'http body pacing not allowed in batch', ASYNC_JOBS_DENIAL,
    'callback respond disabled', 'callback http static disabled', 'callback unconfigured', 'callback prohibited'],
  transport: ['connection reset', 'connection refused', 'tls verification failed', 'rpc abandoned', 'timeout', 'cancelled'],
  validation: ['argument', 'native arguments', 'call id', 'tool timeout', 'job completion', 'job arguments', 'artifact arguments', 'prepare arguments', 'cursor', 'argv', 'malformed request', 'context placement'],
  state: ['run stopped', 'stale parent', 'duplicate tool call', 'verification execution', 'verification version', 'verification role', 'verification job', 'verification evidence',
    'preparation', 'artifact execution', 'package execution', 'static-analyst execution', 'job execution', 'fixed candidate changed', 'job not settled', 'callback tcp port in use', 'deadline']
} satisfies Partial<Record<DenialCategory, string[]>>).flatMap(([category, codes]) => codes.map(code => [code, category as DenialCategory] as const)));
/** V18 WP-P1: the fixed stop-readiness blocker codes (also read by tests/manual/post-fix-verify.py). */
export const STOP_BLOCKERS = ['unreviewed_refutations', 'post_critic_entries', 'post_critic_closed_questions', 'no_critic_review', 'critic_redirect_unexecuted',
  'open_hypotheses', 'open_questions', 'proposed_candidates', 'latest_critic_zero_note'] as const;
export type StopBlocker = typeof STOP_BLOCKERS[number];
/** V18 WP-P2: host phase of a challenge, from mechanical facts only (see ControlService.challengePhase). */
export const CHALLENGE_PHASES = ['explore', 'integrate', 'verify_ready'] as const;
export type ChallengePhase = typeof CHALLENGE_PHASES[number];

// ---- 只依賴 run 設定與呼叫者身分的准入判斷 ----

/** 判斷所需的呼叫者事實；policy 是最底層，只取結構上需要的欄位。 */
type Caller = { readonly role: Role; readonly challengeId?: string };

/** Both layers (tool.before and tool.execute) run this: role must be intake, the challenge must belong to this run. */
export function checkIntake(challenges: PreparedChallenge[] | undefined, binding: Caller, name: string, rawArgs: unknown): Record<string, unknown> {
  if (binding.role !== 'intake') throw new ControlDenied('tool not permitted', name);
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
  if (name === 'challenge.read') {
    try { findChallenge(challenges ?? [], args.id); checkMaterialPath(args.path); } catch (error) { throw intakeRefusal(error); }
  }
  return args;
}
export function intakeRefusal(error: unknown): ControlDenied { return new ControlDenied(error instanceof IntakeRefused ? error.code : 'control error'); }

export function checkProgress(binding: Caller, name: string): void {
  if (!['coordinator', 'recovery-critic'].includes(binding.role)) throw new ControlDenied('tool not permitted', name);
}
/** V8 §2.3.2: the one solver tool of the run-scoped Recovery Critic; it needs no challenge binding and no workspace. */
export function isCriticArtifactRead(binding: Caller, name: string): boolean { return name === 'artifact.read' && binding.role === 'recovery-critic'; }
export function checkSolver(challenges: readonly PreparedChallenge[] | undefined, binding: Caller, name: string): void {
  if (isCriticArtifactRead(binding, name)) return;
  if (!binding.challengeId || !CHALLENGE_ROLES.includes(binding.role) ||
    ((name === 'http.request' || name === 'http.batch' || ['callback.create', 'callback.poll', 'callback.close'].includes(name)) && !['recon', 'domain-solver'].includes(binding.role)) ||
    (name === 'artifact.publish' && binding.role === 'verifier') ||
    (name === 'package.publish' && !['domain-solver','engineer'].includes(binding.role)) ||
    (name === 'package.read' && !['domain-solver','engineer','verifier'].includes(binding.role)) ||
    (['package.prepare','verification.report'].includes(name) && binding.role !== 'verifier')) throw new ControlDenied('tool not permitted');
  if (binding.role === 'static-analyst' && !STATIC_ANALYST_TOOLS.includes(name)) throw new ControlDenied('tool not permitted');
  if (!challenges?.some(c => c.id === binding.challengeId)) throw new ControlDenied('challenge outside run');
}
/** 這次受管工具呼叫最多等多久；順帶拒絕不合法的 timeout／job 參數。 */
export function waitLimit(budget: { readonly allowAsyncJobs?: boolean }, binding: Caller & { readonly expiresAt: number }, name: string, args: Record<string, unknown>): number {
  const bounded = (value: unknown, fallback: number, max: number, min = 1) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new ControlDenied('tool timeout');
    return value;
  };
  if (name === 'job.run') {
    // Both limits are judged here whichever of them sets the wait, so a bad value never costs a job admission.
    bounded(args.timeout_ms, 60000, 600000);
    bounded(args.wait_ms, 5000, 30000, 0);
    if (args.completion !== undefined && args.completion !== 'terminal') throw new ControlDenied('job completion');
    // A prepared package belongs to a Verifier's execution; from any other role it was silently ignored.
    if (args.preparation !== undefined && binding.role !== 'verifier') throw new ControlDenied('job arguments');
    if (isAsyncJob(name, args)) {
      if (budget.allowAsyncJobs !== true) throw new ControlDenied(ASYNC_JOBS_DENIAL);
      if (binding.role === 'verifier') throw new ControlDenied('job arguments');
    }
  }
  const wait = name === 'http.request' || name === 'http.batch' ? bounded(args.timeout_ms, 15000, 60000) :
    name === 'job.run' ? (args.completion === 'terminal' || args.wait_ms === undefined
      ? bounded(args.timeout_ms, 60000, 600000) + 4000
      : bounded(args.wait_ms, 5000, 30000, 0)) :
    name === 'job.cancel' ? 4000 :
    name === 'callback.poll' ? bounded(args.wait_ms, 0, 10000, 0) + 5000 :
    name === 'callback.create' ? 10000 :
    name === 'callback.close' ? 5000 : 15000;
  return Math.max(0, Math.min(wait, binding.expiresAt - Date.now()));
}
