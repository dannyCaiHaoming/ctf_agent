// Independent expectations for the frozen historical profiles config/release-profile.eval-primary.example.json and
// config/release-profile.eval-long-checkpoint.example.json. Later capabilities go to eval-current, never into these values (V27 §3.2).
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

/** V22 §3.1: the complete `budget` of config/release-profile.eval-long-checkpoint.example.json, kept as the V22 checkpoint comparison. */
export const EVAL_LONG_CHECKPOINT_EXPECTED_BUDGET = Object.freeze({
  wallClockMs: 2_700_000,
  maxSteps: 300,
  maxToolJobs: 48,
  maxObservableTokens: 3_500_000,
  allowHttpBatch: true,
  allowCallbackRespond: true,
  allowCallbackHttpStatic: true,
  callbackMaxActivePerSession: 6,
  solverStagnationThreshold: 4,
  solverClosureReserveMs: 240_000,
  solverClosureNoCandidateReserveMs: 90_000,
  solverClosureGraceCalls: 4,
  solverClosureGraceMs: 180_000,
  solverCheckpointAfterModelCalls: 24,
  solverCheckpointAfterTurnMs: 600_000,
  solverCheckpointOnCompactionWithoutWorkbook: true,
  solverCheckpointGraceCalls: 6,
  heavyReasoningStepMs: 120_000,
  heavyReasoningStepTokens: 6_000,
  solverCheckpointHeavyReasoningStreak: 2,
  solverCheckpointHeavyReasoningTotalMs: 300_000,
  contextClosureMinOutputTokens: 4_096,
  modelRequestTimeoutMs: 480_000,
  modelHeaderTimeoutMs: 90_000,
  modelStreamIdleTimeoutMs: 120_000,
  modelReasoningTimeoutMs: 240_000,
  maxProviderRetries: 3,
  maxChildReliabilityStops: 6
} as const);

/** V26.4 §2.1: the four keys that set eval-long-soft apart from eval-long; `--eval-tier long-soft` writes the same four. */
export const EVAL_LONG_SOFT_ADDED_BUDGET = Object.freeze({
  solverCheckpointAfterModelCalls: 12,
  solverCheckpointAfterTurnMs: 600_000,
  solverCheckpointOnCompactionWithoutWorkbook: true,
  minDispatchRemainingMs: 180_000
} as const);

/** V26.4 §2.1: the complete `budget` of config/release-profile.eval-long-soft.example.json, 16 keys. */
export const EVAL_LONG_SOFT_EXPECTED_BUDGET = Object.freeze({
  wallClockMs: 2_700_000,
  maxSteps: 300,
  maxToolJobs: 48,
  maxObservableTokens: 3_500_000,
  allowHttpBatch: true,
  allowCallbackRespond: true,
  allowCallbackHttpStatic: true,
  callbackMaxActivePerSession: 6,
  solverStagnationThreshold: 4,
  solverClosureReserveMs: 180_000,
  solverClosureNoCandidateReserveMs: 60_000,
  solverClosureAfterModelCalls: 24,
  solverCheckpointAfterModelCalls: 12,
  solverCheckpointAfterTurnMs: 600_000,
  solverCheckpointOnCompactionWithoutWorkbook: true,
  minDispatchRemainingMs: 180_000
} as const);
