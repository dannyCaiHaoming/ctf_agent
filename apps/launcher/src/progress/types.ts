// progress ledger 各子模組共用的型別與其常數來源。

export interface ToolArgumentSummary {
  summary: Record<string, unknown>;
  fingerprint: string;
}

export interface ProgressEvent {
  v: 1;
  seq: number;
  at: string;
  elapsedMs: number;
  runId: string;
  sessionId: string;
  role?: string;
  challenge?: string;
  kind: 'run' | 'session' | 'model' | 'tool' | 'dispatch' | 'critic' | 'decision' | 'evidence' | 'budget' | 'error';
  op: string;
  status: string;
  summary: string;
  facts?: Record<string, unknown>;
}

export interface LedgerNote {
  stage: string;
  route: 'continue' | 'redirect' | 'stop_and_report';
  summary: string;
  blocker?: string;
  repeatedRoute?: string;
  nextAction?: string;
  capabilityGap?: { kind: string; detail: string };
  /** Challenge this note reviews or decides; absent on legacy notes (applies to every challenge). */
  challenge?: string;
  /** Workbook entry ids the Critic actually reviewed; absent on legacy notes (falls back to the sequence rule). */
  reviewed_ids?: number[];
  /** At most three short, checkable actions a redirect requires. */
  required_checks?: string[];
  /** Why a Coordinator stop_and_report skips the pending Critic/Engineer review (redacted before audit); suppresses the non-blocking review warnings. */
  skip_review_reason?: string;
  /** V18 WP-P4: closed-set reason of a Coordinator stop_and_report; a role claim, never a success state (`solved` changes nothing). */
  stop_reason_code?: StopReasonCode;
  /** V18 WP-P4: at most three short risks the Coordinator or Critic could not verify (cleaned before audit). */
  unverified_risks?: string[];
  /** V18 WP-P2: Recovery Critic only; with a mode, review coverage follows the listed reviewed_ids alone (see criticReviewOf). */
  review_mode?: ReviewMode;
  /** V21: the host's check of `stop_reason_code` against its own facts (the five checkable codes only); written by the control service, not by a role. */
  stopReasonSupported?: boolean;
}
export const STOP_REASON_CODES = ['solved', 'target_unreachable', 'budget_exhausted', 'time_reserve', 'channels_exhausted', 'hypotheses_exhausted', 'capability_gap', 'other'] as const;
export type StopReasonCode = typeof STOP_REASON_CODES[number];
export const REVIEW_MODES = ['triage', 'stop_review'] as const;
export type ReviewMode = typeof REVIEW_MODES[number];
export const PROGRESS_NOTE_RISKS_MAX = 3, PROGRESS_NOTE_RISK_CHARS = 120;

export const PROGRESS_NOTE_CHALLENGE_MAX = 128, PROGRESS_NOTE_REVIEWED_MAX = 32, PROGRESS_NOTE_CHECKS_MAX = 3, PROGRESS_NOTE_CHECK_CHARS = 160, PROGRESS_NOTE_SKIP_REASON_CHARS = 300;

export interface FinalSummary {
  rootResult?: import('../root-result.js').RootResult;
  trustedResults?: { publications: number; verifications: number; completions: number };
  status: string;
  model: string;
  budget: { maxModelCalls: number; maxObservableTokens: number };
  usage: { availability: string; observableTokens: number; lowerBound: boolean };
}
