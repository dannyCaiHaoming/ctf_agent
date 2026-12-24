// V17 §4: hand-written, frozen expectations for the tool contract, the description budgets and the role file ceilings.
// Never derive a value here from the code or the product files under test: this module loads no other module, reads no
// file and parses nothing, so a wrong implementation cannot confirm itself. tool-contracts-and-budgets.test.ts checks that.
// Lower a ceiling only when the product shrinks; never raise one to make a test pass.

/** UTF-8 byte ceilings of the shared rules and role files, frontmatter and newlines included (V16-2). */
export const ROLE_FILE_MAX_BYTES = Object.freeze({
  'product/AGENTS.md': 3_000,
  'product/opencode/agents/domain-solver.md': 4_500,
  'product/opencode/agents/coordinator.md': 4_000,
  'product/opencode/agents/recovery-critic.md': 3_500,
  'product/opencode/agents/verifier.md': 3_039,
  'product/opencode/agents/static-analyst.md': 2_000
} as const);

/** The shared rules and the three roles that V16-2 slimmed. */
export const SLIMMED_ROLE_FILES = Object.freeze([
  'product/AGENTS.md',
  'product/opencode/agents/domain-solver.md',
  'product/opencode/agents/coordinator.md',
  'product/opencode/agents/recovery-critic.md'
] as const);
/** Ceiling of the four slimmed files together. */
export const SLIMMED_ROLE_FILES_MAX_BYTES = 15_000;
/** The unchanged Verifier, added to the slimmed files for the default role set. */
export const DEFAULT_ROLE_EXTRA_FILE = 'product/opencode/agents/verifier.md';
/** Ceiling of the slimmed files plus the Verifier. */
export const DEFAULT_ROLE_FILES_MAX_BYTES = 18_039;

/** All managed tools the plugin registers, sorted. */
export const MANAGED_TOOL_NAMES_EXPECTED = Object.freeze([
  'artifact.publish', 'artifact.read', 'callback.close', 'callback.create', 'callback.poll', 'challenge.assign', 'challenge.list',
  'challenge.read', 'challenge.unassign', 'completion.request', 'experience.read', 'experience.search', 'http.batch', 'http.request',
  'job.cancel', 'job.read', 'job.run', 'package.prepare', 'package.publish', 'package.read', 'progress.note', 'progress.read',
  'recon.note', 'recon.read', 'task.stop', 'verification.read', 'verification.report', 'workspace.diff', 'workspace.list',
  'workspace.read', 'workspace.search', 'workspace.view', 'workspace.write'
] as const);

/** The 29 managed tools with their own description (the keys of the plugin description table). */
export const DESCRIBED_TOOLS = Object.freeze([
  'recon.note', 'recon.read', 'experience.search', 'experience.read', 'progress.read', 'progress.note',
  'completion.request', 'verification.report', 'verification.read', 'package.prepare', 'challenge.assign',
  'package.publish', 'package.read', 'artifact.publish', 'artifact.read',
  'workspace.list', 'workspace.read', 'workspace.view', 'workspace.search', 'workspace.diff', 'workspace.write',
  'job.run', 'http.request', 'http.batch', 'callback.create', 'callback.poll', 'callback.close',
  'challenge.list', 'challenge.read'
] as const);

/** The 4 managed tools without their own description: they fall back to the generic text. */
export const GENERIC_DESCRIPTION_TOOLS = Object.freeze(['challenge.unassign', 'job.cancel', 'job.read', 'task.stop'] as const);
/** Start of the generic fallback description. */
export const GENERIC_DESCRIPTION_PREFIX = 'CTF managed ';

/** Tools whose arguments the plugin checks strictly before the host sees them. */
export const STRICT_TOOLS_EXPECTED = Object.freeze(['callback.create', 'package.publish', 'verification.report'] as const);

/** UTF-8 byte budgets of the plugin tool descriptions. */
export const DESCRIPTION_BUDGET = Object.freeze({
  /** Sum of the 29 own descriptions: at least this many bytes ... */
  describedTotalMinBytes: 6_000,
  /** ... and at most this many. */
  describedTotalMaxBytes: 11_264,
  /** Sum of the own descriptions of the tools the Domain Solver may call. */
  domainSolverMaxBytes: 6_800,
  /** challenge.assign, at most. */
  challengeAssignBytes: 608,
  /** http.batch, at most. */
  httpBatchMaxBytes: 294,
  /** job.run base description (no tool inventory), at most. */
  jobRunBytes: 452,
  /** artifact.read, at most. */
  artifactReadBytes: 414
} as const);
