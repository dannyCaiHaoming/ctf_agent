/**
 * Pi Host Foundation Extension 的公開入口。宿主 Worker 依啟動參數載入本模組，取得 extension 工廠與三個宿主 port。
 * 只匯入 Pi SDK、typebox 與 node 內建；宿主型別以結構相容方式宣告，不匯入 `@ctf/*`。
 */
import { createCtfPiController } from './controller.js';
import type { PiHostExtensionOptions, PiHostExtensionRuntime } from './types.js';

export function createPiHostExtension(options: PiHostExtensionOptions): PiHostExtensionRuntime {
  return createCtfPiController(options).runtime;
}

export { createCtfPiController, type CtfPiController } from './controller.js';
export { COMPACTION_RETENTION_RULES } from './context-feed.js';
export { MANAGED_TOOL_DESCRIPTIONS, toolDescription } from './descriptions.js';
export { CALLBACK_ARG_HINTS, classifyCallbackCreateArgError, MANAGED_TOOL_NAMES, managedArguments, managedToolRule, STRICT_TOOLS } from './schemas.js';
export { managedToolId } from './tool-flow.js';
export type * from './types.js';
