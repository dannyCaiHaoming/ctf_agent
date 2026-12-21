import { MAX_CALLBACKS_CREATED_PER_CHALLENGE, MAX_CALLBACKS_CREATED_PER_RUN, MAX_CALLBACKS_CREATED_PER_SESSION, MAX_CALLBACKS_PER_CHALLENGE, MAX_CALLBACKS_PER_RUN, MAX_CALLBACKS_PER_SESSION } from './callback-tools.js';
import type { HttpTransportDiagnostics } from './http-tools.js';

export type DenialCategory = 'policy' | 'closure' | 'budget' | 'dispatch' | 'validation' | 'artifact_source' | 'transport' | 'state' | 'other';

export const SOLVER_CLOSURE_DENIAL = 'solver closure: exploration disabled — publish needed materials, update workbook, and hand back to Coordinator';
export const SOLVER_CLOSURE_GRACE_DENIAL = 'solver closure: grace budget exhausted';
export const STATIC_ANALYST_CAP_DENIAL = 'static-analyst: model-call budget exhausted';
export const RECON_EXHAUSTED_DENIAL = 'recon closure: model-call budget exhausted';
export const RECON_CLOSURE_DENIAL = 'recon closure: exploration disabled — publish needed materials and hand off';
export const ASYNC_JOBS_DENIAL = 'async jobs disabled';
/** V18 WP-P1: refusal of a job.run beyond the exploration share (Verifier reserve) or the per-execution job limit. */
export const JOB_EXPLORATION_LIMIT = 'job exploration limit';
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
  validation: ['native arguments', 'call id', 'tool timeout', 'job completion', 'job arguments', 'artifact arguments', 'prepare arguments', 'cursor', 'argv', 'malformed request', 'context placement'],
  state: ['run stopped', 'stale parent', 'duplicate tool call', 'verification execution', 'verification version', 'verification role', 'verification job', 'verification evidence',
    'preparation', 'artifact execution', 'package execution', 'static-analyst execution', 'job execution', 'fixed candidate changed', 'job not settled', 'callback tcp port in use', 'deadline']
} satisfies Partial<Record<DenialCategory, string[]>>).flatMap(([category, codes]) => codes.map(code => [code, category as DenialCategory] as const)));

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
      : (code === 'read path' || code === 'connection refused' || code === 'connection reset' || code === 'callback session active limit' || code === 'artifact source' || code === 'workspace path') && hint ? `${bare}. ${hint}`
      : fixedHint ? `${bare}. ${fixedHint}` : bare);
    this.auditMessage = bare;
    this.category = DENIAL_CATEGORY_BY_CODE.get(code) ?? 'other';
  }
}
