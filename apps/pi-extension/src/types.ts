/**
 * 與 `packages/pi-bridge/src/contracts.ts` 結構相容的型別。本套件不得匯入 `@ctf/*`（宿主以結構型別接上），
 * 相容性由契約測試的型別指派檢查守住；契約已凍結，這裡只能照抄，不能增刪欄位。
 */
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

export interface PromptPart { type: 'text'; text: string; synthetic?: boolean }
export type GateRequestKind = 'primary' | 'compaction';
export type GateTimeoutSource = 'request_timeout' | 'header_timeout' | 'stream_idle_timeout';
export type GateRefusalCode = 'gate_refused' | 'gate_pending_failure' | 'gate_unmanaged_model' | 'gate_cap_violation' | 'gate_deadline';

export interface ModelCallFacts {
  requestKind: GateRequestKind;
  attempt: number;
  providerID: string;
  modelID: string;
  messageID?: string;
  requestMessageIDs: readonly string[];
  engineMaxTokens: number;
  requestMaxTokensObserved: number;
}
export interface ModelAdmission { admitNo: number; maxOutputTokens: number }

export type GateStreamPart = 'first-token' | 'text' | 'reasoning' | 'tool-call';
export interface GateStreamEvent { admitNo: number; attempt: number; requestKind: GateRequestKind; part: GateStreamPart }
export interface GateRequestOutcome {
  admitNo: number;
  attempt: number;
  requestKind: GateRequestKind;
  status: 'completed' | 'failed';
  httpStatusCode?: number;
  timeoutSource?: GateTimeoutSource;
  refusalCode?: GateRefusalCode;
}

export type PendingFailureSource = 'chat_message' | 'context_prepare' | 'anchor' | 'compaction';
export interface PendingFailurePort {
  hasPendingFailure: (sessionID: string) => boolean;
  setPendingFailure: (sessionID: string, source: PendingFailureSource) => void;
  clearPendingFailure: (sessionID: string) => PendingFailureSource | undefined;
}

export interface GateHookPort extends PendingFailurePort {
  beforeModelCall: (sessionID: string, facts: ModelCallFacts) => Promise<ModelAdmission>;
  retryAdmission: (sessionID: string, facts: ModelCallFacts) => ModelAdmission | undefined;
  endAdmission: (sessionID: string, admitNo: number) => void;
  onStreamEvent: (sessionID: string, event: GateStreamEvent) => void;
  onRequestSettled: (sessionID: string, outcome: GateRequestOutcome) => void;
}

export interface CompactionInstructions { instructions: string }
export type CompactionReport =
  | { status: 'ended' }
  | { status: 'failed'; errorName?: string; statusCode?: number; timeoutSource?: GateTimeoutSource };
export interface HostCompactionPort extends PendingFailurePort {
  prepareCompaction: (sessionID: string, signal?: AbortSignal) => Promise<CompactionInstructions>;
  reportCompaction: (sessionID: string, report: CompactionReport) => void;
}

export interface IncomingMessage { agent: string; messageID: string; parts: readonly PromptPart[]; synthetic: boolean }
export interface IncomingMessageAcceptance { suffix: readonly string[] }
export interface IncomingMessagePort {
  onIncomingMessage: (sessionID: string, message: IncomingMessage) => Promise<IncomingMessageAcceptance>;
}

export interface SubagentDispatchRequest {
  parentID: string;
  callID: string;
  agent: string;
  description: string;
  prompt: string;
  sessionID?: string;
}
export interface SubagentDispatchPort {
  dispatch: (request: SubagentDispatchRequest, signal?: AbortSignal) => Promise<{ sessionID: string }>;
}

export interface HostSessionHooks {
  agentOf: (sessionID: string) => string | undefined;
  activeAssistantMessageID: (sessionID: string) => string | undefined;
}

export interface PiHostExtensionOptions {
  controlUrl: string;
  controlToken: string;
  tools: readonly string[];
  skillRoot: string;
  subagentPort: SubagentDispatchPort;
  sessionHooks: HostSessionHooks;
  requestTimeoutMs?: number;
  toolInventory?: string;
  toolSummary?: string;
}
export interface PiHostExtensionRuntime {
  extensionFactory: ExtensionFactory;
  gatePort: GateHookPort;
  messagePort: IncomingMessagePort;
  compactionPort: HostCompactionPort;
}
