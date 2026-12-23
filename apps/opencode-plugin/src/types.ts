// 插件選項與引擎事件的結構型別放在這裡：index 與 controller 共用，且不產生 runtime 程式。
import type { JsonObject } from './facts.js';
import type { AnySchema } from './schemas.js';

export interface CTFPluginOptions {
  controlUrl: string;
  controlToken: string;
  /** Managed tools to register by name; the launcher passes the intake tools. */
  tools: string[];
  /** Per-request limit; an unanswered request is a denial. */
  requestTimeoutMs?: number;
  /** Tool inventory path inside the job tool image; set only when jobs run in the tool image. */
  toolInventory?: string;
  /** Compact mechanically generated environment & mount summary for job.run (design §5). */
  toolSummary?: string;
}

/** Minimal structural views of the v2 hook payloads the controller reads or writes. */
export interface ModelRefView { providerID: string; id: string }
export interface ToolBeforeEvent { tool: string; sessionID: string; messageID: string; id: string; agent?: string; input: unknown }
export type ToolAfterEvent = { tool: string; sessionID: string; messageID: string; id: string; agent?: string; input: unknown } &
  ({ status: 'completed'; result: { output?: unknown; content?: string | ReadonlyArray<ToolContent>; metadata?: JsonObject } } | { status: 'error'; error?: { message?: string } });
export type ToolContent = { type: 'text'; text: string } | { type: 'file'; uri: string; mime: string; name?: string };
export interface PromptEvent { sessionID: string; messageID: string; prompt: { text: string } }
export interface RequestMessageView { role: string; content: ReadonlyArray<unknown> | string; /** Engine message id; a post-compaction checkpoint carries the compaction id. */ id?: string }
export interface ContextEvent { sessionID: string; agent: string; model: ModelRefView; messages: RequestMessageView[]; options: { maxTokens?: number } }
export interface CompactionEvent extends ContextEvent { system: Array<{ type: 'text'; text: string }> }
export interface RetryEvent { sessionID: string; agent: string; model: ModelRefView; error: { type?: string; message?: string; status?: number }; attempt: number; decision: { retry: boolean } }
export interface EngineEvent { type: string; created?: number; durable?: { seq?: number }; data?: JsonObject }
export interface ToolCallContext { sessionID: string; messageID: string; id: string; signal?: AbortSignal }
export interface CanonicalMessage { id: string; type: string; text?: string; /** `compaction` records only: running | completed | failed. */ status?: string; time?: { created?: number; completed?: number }; retry?: { attempt?: number }; outcome?: string }
export interface ControllerDeps {
  session?: {
    context(input: { sessionID: string }): Promise<ReadonlyArray<unknown>>;
    get(input: { sessionID: string }): Promise<{ agent?: string }>;
  };
}
export interface ManagedTool { id: string; name: string; description: string; input: AnySchema; execute(input: unknown, context: ToolCallContext): Promise<{ content: ToolContent[] }> }
