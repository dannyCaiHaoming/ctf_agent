/**
 * 任務進度通知：只在 agent 執行期間每 5 分鐘透過 Pi 的 notify 顯示目前在做什么、大致目的與最近思路。
 * 只讀取 Pi 事件（公開文字、思考串流、工具名稱與參數、工具串流輸出）；不改模型上下文或檔案。
 *
 * 不可移除的長跑進度修正：求解器啟動指令常以 `2>&1 | tail -N` 收尾，tail 會把
 * stderr 的 `[progress]` 全緩衝到結束才吐，Pi 的 tool_execution_update 在途中沒有資料，
 * 5 分鐘通知就只能重複啟動時的目的；因此 tool_call hook 只對 bash 的
 * run-one.mts／launch.ts 指令移除尾端 tail（Pi 的 bash 工具本身已會截尾），
 * 讓 `[progress]` 持續串流到通知。其他指令不得套用，避免改變模型可見輸出。
 * TUI 顯示通知；T3 Code 的 pi provider 會把它顯示成 thread 內的 system notice。
 * 安裝：複製到 `~/.pi/agent/extensions/task-progress.ts`（Pi 會自動載入）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const TASK_PROGRESS_INTERVAL_MS = 5 * 60 * 1000;
const MAX_TASK_TEXT = 100;
const MAX_TOOL_DETAIL = 90;
const MAX_PURPOSE = 180;
const MAX_THOUGHT = 200;
const MAX_TOOL_OUTPUT = 180;
const MAX_LIVE_BUFFER = 16_000;

export interface TaskProgressOptions {
  intervalMs?: number;
  now?: () => number;
}

interface ActiveTool {
  name: string;
  detail: string;
  startedAt: number;
  purpose: string;
  /** 工具串流輸出的最新摘要；長時間執行的工具靠它刷新進度，不再只重述啟動時的目的。 */
  output: string;
  outputAt: number | null;
}

/** 壓成單行並截斷，避免命令換行或過長內容撐爆通知。 */
function oneLine(value: string, max: number): string {
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 取最近 2 句並限制長度；思考內容很長時保留最接近目前動作的思路。 */
function excerpt(value: string, max: number): string {
  const text = oneLine(value, 100_000);
  if (!text) return "";
  const sentences = text.split(/(?<=[。！？!?；;])\s*/).filter(Boolean);
  const picked = sentences.slice(-2).join(" ") || text;
  return picked.length > max ? `…${picked.slice(-(max - 1))}` : picked;
}

/** 只保留尾端緩衝，長思考串流不用每 token 複製整段。 */
function appendTail(buffer: string, delta: string): string {
  const next = buffer + delta;
  return next.length > MAX_LIVE_BUFFER * 2 ? next.slice(-MAX_LIVE_BUFFER) : next;
}

function contentText(message: unknown, kind: "text" | "thinking"): string {
  if (!message || typeof message !== "object") return "";
  const record = message as { role?: unknown; content?: unknown };
  if (record.role !== "assistant" || !Array.isArray(record.content)) return "";
  const parts: string[] = [];
  for (const part of record.content) {
    if (!part || typeof part !== "object") continue;
    const block = part as Record<string, unknown>;
    if (block.type !== kind) continue;
    const value = kind === "thinking" ? block.thinking : block.text;
    if (typeof value === "string" && value.trim()) parts.push(value);
  }
  return parts.join(" ");
}

/**
 * 求解器長 run 的進度在 stderr；`| tail -N` 會緩衝到程序結束，移除它讓 tool_execution_update 持續有輸出。
 * 只限 run-one.mts／launch.ts，其他指令保留原本的 tail 行為（例如 npm run check 仍只取尾端輸出）；
 * 不要改成通用拆 tail，那會改變其他工具呼叫的模型可見輸出。
 */
function streamSolverProgressCommand(command: string): string | undefined {
  if (!/\b(?:run-one\.mts|launch\.ts)\b/.test(command)) return undefined;
  const stripped = command.replace(/\s*\|\s*tail\s+(?:-n\s*|-)?\d+\s*$/, "");
  return stripped === command ? undefined : stripped;
}

/** 工具參數單行預覽：多行命令跳過純賦值行；超長時保留頭尾，讓開頭動作與結尾條件都可見。 */
function toolDetail(value: string): string {
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const picked = lines.length > 1 ? (lines.find(line => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) ?? lines[0] ?? value) : value;
  const text = oneLine(picked, 100_000);
  if (text.length <= MAX_TOOL_DETAIL) return text;
  const head = Math.ceil((MAX_TOOL_DETAIL - 1) / 2), tail = MAX_TOOL_DETAIL - 1 - head;
  return `${text.slice(0, head)}…${text.slice(-tail)}`;
}

function describeTool(_name: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  for (const key of ["command", "cmd", "path", "file_path", "filePath", "pattern", "url", "query"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return toolDetail(value);
  }
  return "";
}

/** 工具串流輸出（例如 bash 的 partialResult）可能是一整份快照；只取出文字部分。 */
function toolOutputText(partialResult: unknown): string {
  if (typeof partialResult === "string") return partialResult;
  if (!partialResult || typeof partialResult !== "object") return "";
  const record = partialResult as { content?: unknown; output?: unknown; text?: unknown };
  const texts: string[] = [];
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (!part || typeof part !== "object") continue;
      const block = part as { type?: unknown; text?: unknown };
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) texts.push(block.text);
    }
  }
  if (texts.length) return texts.join("\n");
  if (typeof record.output === "string") return record.output;
  if (typeof record.text === "string") return record.text;
  return "";
}

/** 取工具輸出最晚的非空行（最多兩行），剝除 ANSI 控制碼並壓成單行。 */
function toolOutputSummary(value: string, max: number): string {
  const lines = value
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .slice(-4_000)
    .split(/\r\n?|\n/)
    .map(line => oneLine(line, 4_000))
    .filter(Boolean);
  if (!lines.length) return "";
  const tail = lines.slice(-2).join(" / ");
  return tail.length > max ? `…${tail.slice(-(max - 1))}` : tail;
}

/** 沒有 session 名稱時的粗略任務描述：優先找任務／需求行，否則取第一個非邊界行。 */
function promptSummary(prompt: string): string {
  const lines = prompt.split(/\r?\n/)
    .map(line => line.replace(/^[\s#>*\-]+/, "").replace(/\*\*/g, "").trim())
    .filter(Boolean);
  const preferred = lines
    .find(line => /^(?:【(?:任務|需求|目標)】|(?:任務|任务|Task|需求|目標|目标)\s*[:：])/i.test(line))
    ?.replace(/^(?:【(?:任務|需求|目標)】|(?:任務|任务|Task|需求|目標|目标)\s*[:：])\s*/i, "");
  const fallback = lines.find(line => !line.startsWith("【強制工程邊界聲明】"));
  return oneLine(preferred || fallback || lines[0] || "", MAX_TASK_TEXT);
}

function sessionTitle(ctx: ExtensionContext | undefined): string {
  try {
    return oneLine(ctx?.sessionManager?.getSessionName?.() ?? "", MAX_TASK_TEXT);
  } catch {
    return "";
  }
}

export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const two = (value: number) => String(value).padStart(2, "0");
  return hours ? `${hours}h${two(minutes)}m${two(total % 60)}s` : `${minutes}m${two(total % 60)}s`;
}

export function installTaskProgress(pi: ExtensionAPI, options: TaskProgressOptions = {}): void {
  const intervalMs = options.intervalMs ?? TASK_PROGRESS_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError("task progress interval must be positive");
  const now = options.now ?? Date.now;

  let timer: ReturnType<typeof setInterval> | undefined;
  let ctx: ExtensionContext | undefined;
  let running = false;
  let startedAt = 0;
  let waitingSince = 0;
  let waitingForModel = false;
  let turns = 0;
  let completedTools = 0;
  let lastAssistantText = "";
  let currentPurpose = "";
  let liveText = "";
  let liveThinking = "";
  let sessionName = "";
  let userTask = "";
  const activeTools = new Map<string, ActiveTool>();

  const clearTimer = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const resetRun = () => {
    clearTimer();
    running = false;
    startedAt = 0;
    waitingSince = 0;
    waitingForModel = false;
    turns = 0;
    completedTools = 0;
    lastAssistantText = "";
    currentPurpose = "";
    liveText = "";
    liveThinking = "";
    activeTools.clear();
  };

  const resetSession = () => {
    resetRun();
    sessionName = "";
    userTask = "";
  };

  const beginWaitingForModel = () => {
    waitingForModel = true;
    waitingSince = now();
  };

  const describeCurrent = (at: number): string => {
    if (activeTools.size > 0) {
      const tools = [...activeTools.values()];
      const shown = tools.slice(0, 2).map(tool => {
        const detail = tool.detail ? `${tool.detail}，` : "";
        return `${tool.name}（${detail}已跑 ${formatElapsed(at - tool.startedAt)}）`;
      }).join("、");
      const more = tools.length > 2 ? ` 等 ${tools.length} 項` : "";
      const purpose = tools.find(tool => tool.purpose)?.purpose || currentPurpose || excerpt(lastAssistantText, MAX_PURPOSE);
      const latestOutput = tools
        .filter(tool => tool.output && tool.outputAt !== null)
        .sort((a, b) => (b.outputAt ?? 0) - (a.outputAt ?? 0))[0];
      const firstStartedAt = Math.min(...tools.map(tool => tool.startedAt));
      const outputText = latestOutput
        ? `；最新輸出（${latestOutput.name}，${formatElapsed(at - (latestOutput.outputAt ?? at))}前）：${latestOutput.output}`
        : at - firstStartedAt >= 60_000 ? `；尚無輸出（已等 ${formatElapsed(at - firstStartedAt)}）` : "";
      return `目前正在執行工具 ${shown}${more}${purpose ? `：${purpose}` : ""}${outputText}`;
    }
    const wait = formatElapsed(at - waitingSince);
    const liveThought = excerpt(liveThinking, MAX_THOUGHT);
    const liveReply = excerpt(liveText, MAX_THOUGHT);
    if (liveReply) return `模型正在回應（已等 ${wait}）：${liveReply}`;
    if (liveThought) return `模型正在思考（已等 ${wait}）：${liveThought}`;
    if (currentPurpose) return `等待模型回應（已等 ${wait}），上一段想法：${currentPurpose}`;
    return `等待模型回應（已等 ${wait}）`;
  };

  const report = () => {
    if (!running || !ctx?.hasUI) return;
    try {
      const at = now();
      const elapsed = formatElapsed(at - startedAt);
      const task = oneLine(sessionName || userTask, MAX_TASK_TEXT);
      const header = `[進度 ${elapsed}]${task ? ` 任務：${task}。` : " "}`;
      const detail = describeCurrent(at).replace(/[。\s]+$/, "");
      const stats = `第 ${Math.max(turns, 1)} 回合，已完成 ${completedTools} 次工具呼叫。`;
      ctx.ui.notify(`${header}${detail}。 ${stats}`, "info");
    } catch {
      // 進度通知是輔助資訊；UI 失敗不影響 agent 執行。
    }
  };

  pi.on("session_start", (_event, context) => {
    ctx = context;
    resetSession();
    sessionName = sessionTitle(context);
  });
  pi.on("session_info_changed", (event, context) => {
    ctx = context;
    sessionName = oneLine(event.name ?? "", MAX_TASK_TEXT);
  });
  pi.on("session_shutdown", () => {
    resetSession();
    ctx = undefined;
  });
  pi.on("before_agent_start", (event, context) => {
    ctx = context;
    if (event.messageType === "user" && event.prompt.trim()) userTask = promptSummary(event.prompt);
    if (!sessionName) sessionName = sessionTitle(context);
  });
  pi.on("agent_start", (_event, context) => {
    ctx = context;
    if (running) return;
    resetRun();
    running = true;
    startedAt = now();
    beginWaitingForModel();
    if (!sessionName) sessionName = sessionTitle(context);
    timer = setInterval(report, intervalMs);
    const handle = timer as unknown as { unref?: () => void };
    handle.unref?.();
  });
  pi.on("agent_settled", (_event, context) => {
    ctx = context;
    running = false;
    clearTimer();
    activeTools.clear();
  });
  pi.on("message_start", (event, context) => {
    ctx = context;
    const message = event.message as { role?: unknown } | undefined;
    if (message?.role === "assistant") {
      liveText = "";
      liveThinking = "";
      // 新的回應尚未產出內容前，不要把上一回合的目的當成目前想法。
      currentPurpose = "";
    }
  });
  pi.on("message_update", (event, context) => {
    ctx = context;
    const update = event.assistantMessageEvent as { type?: unknown; delta?: unknown };
    const delta = typeof update?.delta === "string" ? update.delta : "";
    if (!delta) return;
    if (update.type === "thinking_delta") liveThinking = appendTail(liveThinking, delta);
    else if (update.type === "text_delta") liveText = appendTail(liveText, delta);
  });
  pi.on("message_end", (event, context) => {
    ctx = context;
    const message = event.message as { role?: unknown } | undefined;
    if (message?.role !== "assistant") return;
    const text = contentText(message, "text");
    const thinking = contentText(message, "thinking");
    if (text.trim()) liveText = text.length > MAX_LIVE_BUFFER * 2 ? text.slice(-MAX_LIVE_BUFFER) : text;
    if (thinking.trim()) liveThinking = thinking.length > MAX_LIVE_BUFFER * 2 ? thinking.slice(-MAX_LIVE_BUFFER) : thinking;
    const publicSummary = excerpt(text, MAX_PURPOSE);
    if (publicSummary) lastAssistantText = excerpt(text, 140);
    const purpose = publicSummary || excerpt(thinking, MAX_PURPOSE);
    if (purpose) currentPurpose = purpose;
  });
  pi.on("turn_start", (_event, context) => {
    ctx = context;
    turns += 1;
    liveText = "";
    liveThinking = "";
    if (activeTools.size === 0) beginWaitingForModel();
  });
  pi.on("turn_end", (_event, context) => {
    ctx = context;
    if (activeTools.size === 0) beginWaitingForModel();
  });
  pi.on("tool_call", event => {
    if (event.toolName !== "bash") return;
    const input = event.input as { command?: unknown };
    if (typeof input.command !== "string") return;
    const stripped = streamSolverProgressCommand(input.command);
    if (!stripped) return;
    input.command = stripped;
    // tool_execution_start 在 tool_call 之前已記錄原始指令；同步換成實際執行的版本，通知才顯示真正跑的指令。
    const tool = activeTools.get(event.toolCallId);
    if (tool) tool.detail = toolDetail(stripped);
  });
  pi.on("tool_execution_start", (event, context) => {
    ctx = context;
    const purpose = currentPurpose || excerpt(liveText, MAX_PURPOSE) || excerpt(liveThinking, MAX_PURPOSE);
    activeTools.set(event.toolCallId, {
      name: event.toolName,
      detail: describeTool(event.toolName, event.args),
      startedAt: now(),
      purpose,
      output: "",
      outputAt: null,
    });
    waitingForModel = false;
  });
  pi.on("tool_execution_update", (event, context) => {
    ctx = context;
    const tool = activeTools.get(event.toolCallId);
    if (!tool) return;
    const text = toolOutputText(event.partialResult);
    if (!text) return;
    const summary = toolOutputSummary(text, MAX_TOOL_OUTPUT);
    // 相同快照不更新時間，否則靜止的工具會被誤報成剛有新輸出。
    if (!summary || summary === tool.output) return;
    tool.output = summary;
    tool.outputAt = now();
  });
  pi.on("tool_execution_end", (event, context) => {
    ctx = context;
    activeTools.delete(event.toolCallId);
    completedTools += 1;
    if (activeTools.size === 0) beginWaitingForModel();
  });
}

export default function taskProgressExtension(pi: ExtensionAPI): void {
  installTaskProgress(pi);
}
