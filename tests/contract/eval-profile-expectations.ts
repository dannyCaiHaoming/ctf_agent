// Independent expectations for config/release-profile.eval-primary.example.json, shared by the V8–V13 contract tests.
// Written by hand and frozen: never derive a value here from the profile under test, or a wrong profile would confirm itself.

/** The complete `budget` object, key for key. */
export const EVAL_PRIMARY_EXPECTED_BUDGET = Object.freeze({
  wallClockMs: 1_800_000,
  maxSteps: 300,
  maxToolJobs: 64,
  maxObservableTokens: 3_000_000,
  allowHttpBatch: true,
  allowHttpBodyPacing: false,
  allowCallbackRespond: true,
  allowCallbackHttpStatic: true,
  callbackMaxActivePerSession: 6,
  solverStagnationThreshold: 4,
  solverClosureAfterTurnMs: 660_000,
  solverClosureGraceCalls: 4,
  solverClosureGraceMs: 180_000,
  solverClosureReserveMs: 300_000,
  solverClosureNoCandidateReserveMs: 120_000,
  modelRequestTimeoutMs: 360_000,
  modelHeaderTimeoutMs: 90_000,
  modelStreamIdleTimeoutMs: 90_000,
  maxProviderRetries: 3,
  maxChildReliabilityStops: 6,
  requireVerification: false
} as const);

/** V9-1: the settings that set eval-primary apart from eval-baseline; the baseline carries none of these keys. */
export const RELIABILITY_ENVELOPE_CHANGED = Object.freeze({
  solverClosureAfterTurnMs: 660_000,
  solverClosureGraceCalls: 4,
  solverClosureGraceMs: 180_000,
  modelRequestTimeoutMs: 360_000,
  modelHeaderTimeoutMs: 90_000,
  modelStreamIdleTimeoutMs: 90_000,
  maxProviderRetries: 3
} as const);

/** V10-1C: the model reliability bounds; the baseline carries none of these keys either. */
export const RELIABILITY_BOUNDS = Object.freeze({
  modelRequestTimeoutMs: 360_000,
  modelHeaderTimeoutMs: 90_000,
  modelStreamIdleTimeoutMs: 90_000,
  maxProviderRetries: 3,
  maxChildReliabilityStops: 6
} as const);

/** V12: the optional fields eval-primary sets explicitly; the baseline carries none of the last three. */
export const CLOSURE_CAP_EXPECTED = Object.freeze({
  solverClosureAfterTurnMs: 660_000,
  solverClosureGraceCalls: 4,
  solverClosureGraceMs: 180_000,
  allowHttpBodyPacing: false
} as const);
