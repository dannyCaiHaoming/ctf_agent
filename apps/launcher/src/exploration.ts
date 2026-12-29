/**
 * 重複操作偵測：依工具參數正規化與完整結果摘要辨認重複，產生非阻擋提醒。
 * 只由 solver 接線；verifier 不建立、不寫入也不注入。
 */
import { createHash } from 'node:crypto';

export interface ToolAuditAction {
  /** 宿主正規化後的動作識別；只存在記憶體，不寫進 trace。 */
  key: string;
  /** 安全摘要：程式／方法／路徑等，不含 query string、header 值、body、argv 其餘參數。 */
  label: string;
  resultDigest: string;
  ref?: string;
}

export interface ToolAudit { actions: ToolAuditAction[] }

export interface ToolRecordForTracker {
  tool: string;
  toolCallId?: string;
  args: Record<string, unknown>;
  isError: boolean;
  value: unknown;
  audit?: ToolAudit;
}

export interface DuplicateTraceEvent {
  type: 'exploration.duplicate';
  id: string;
  actionId: string;
  tool: string;
  label: string;
  ref: string | null;
  occurrence: number;
  threshold: number;
  reminded: boolean;
  compaction: boolean;
  readFromStart?: number;
}

export interface PendingDuplicateReminder {
  id: string;
  tool: string;
  kind: 'workspace' | 'job' | 'http';
  label: string;
  ref?: string;
  crossedCompaction: boolean;
  compactionAtDetection: number;
  threshold: number;
  occurrence: number;
  readFromStart?: number;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const sha256 = (input: string | Buffer): string => createHash('sha256').update(input).digest('hex');
const str = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

const normalizeCursor = (cursor: unknown): string => cursor === undefined || cursor === null || cursor === '' || cursor === '0' ? '0' : String(cursor);
const sortedNeedles = (args: Record<string, unknown>): string[] => {
  if (Array.isArray(args.needles)) return args.needles.filter((n): n is string => typeof n === 'string').sort();
  return typeof args.needle === 'string' ? [args.needle] : [];
};
const safePathLabel = (path: unknown): string => {
  if (typeof path !== 'string' || !path) return '(all)';
  return path.length > 120 ? `${path.slice(0, 117)}...` : path;
};
const safeProgramLabel = (argv: unknown): string => {
  if (!Array.isArray(argv) || typeof argv[0] !== 'string') return 'program';
  const raw = argv[0].split('/').pop() ?? argv[0];
  const noQuery = raw.split('?')[0]!;
  return noQuery.slice(0, 80) || 'program';
};
const httpLabel = (args: Record<string, unknown>): string => {
  const method = typeof args.method === 'string' ? args.method.toUpperCase() : 'GET';
  const url = typeof args.url === 'string' ? args.url : '';
  try {
    const parsed = new URL(url);
    return `HTTP ${method} ${parsed.origin}${parsed.pathname}`.slice(0, 200);
  } catch { return `HTTP ${method}`; }
};
const normalizeHeaders = (headers: unknown): string => {
  if (!isObject(headers)) return '[]';
  const entries = Object.entries(headers).filter(([, value]) => typeof value === 'string')
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
};

interface PairState {
  actionKey: string;
  actionId: string;
  tool: string;
  kind: 'workspace' | 'job' | 'http';
  resultDigest: string;
  label: string;
  ref?: string;
  count: number;
  reminded: boolean;
  lastSeenCompaction: number;
}

/**
 * 重複操作偵測。重複必須同時符合正規化動作參數與完整結果摘要；
 * 結果不同視為新結果，不提醒。HTTP 第 3 次起、job／workspace 第 2 次起才提醒。
 */
export class ActionTracker {
  readonly #writtenFiles = new Map<string, string>();
  readonly #actions = new Map<string, string>();
  readonly #pairs = new Map<string, PairState>();
  readonly #pending: PendingDuplicateReminder[] = [];
  readonly #readFromStart = new Map<string, number>();
  readonly #maxReminders: number;
  #actionSeq = 0;
  #duplicateSeq = 0;
  #reminderCount = 0;
  #compactionCount = 0;

  constructor(options: { maxReminders?: number } = {}) {
    this.#maxReminders = options.maxReminders ?? 5;
  }

  get compactionCount(): number { return this.#compactionCount; }
  get reminderCount(): number { return this.#reminderCount; }
  get pendingReminderCount(): number { return this.#pending.length; }

  /** 壓縮成功時呼叫；用於把跨壓縮重複提醒改成先寫筆記再決定是否重讀。 */
  noteCompaction(): void { this.#compactionCount++; }

  /** 模型成功寫入的檔案路徑集合（skill 掃描用來排除自己寫出的檔案）。 */
  writtenPaths(): ReadonlySet<string> { return new Set(this.#writtenFiles.keys()); }
  writtenFiles(): ReadonlyMap<string, string> { return new Map(this.#writtenFiles); }
  writtenFingerprint(): string {
    return [...this.#writtenFiles.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, hash]) => `${path}:${hash}`).join(',');
  }
  readFromStartCount(path: string): number { return this.#readFromStart.get(path) ?? 0; }
  pendingReminders(): readonly PendingDuplicateReminder[] { return this.#pending; }

  observe(records: ToolRecordForTracker | readonly ToolRecordForTracker[]): DuplicateTraceEvent[] { return this.ingest(records); }

  #recordWrite(record: ToolRecordForTracker): void {
    const value = isObject(record.value) ? record.value : {};
    const path = str(value.path) ?? str(record.args.path);
    let hash = str(value.sha256);
    if (!hash && typeof record.args.content === 'string') {
      hash = sha256(Buffer.from(record.args.content, record.args.encoding === 'base64' ? 'base64' : 'utf8'));
    }
    if (path && hash) this.#writtenFiles.set(path, hash);
  }

  ingest(rawRecords: ToolRecordForTracker | readonly ToolRecordForTracker[]): DuplicateTraceEvent[] {
    const records: readonly ToolRecordForTracker[] = Array.isArray(rawRecords) ? rawRecords : [rawRecords as ToolRecordForTracker];
    const events: DuplicateTraceEvent[] = [];
    // 依 records 原始順序逐筆處理：寫檔只影響它之後的 job／body_path 指紋，同批較早的呼叫仍用寫前內容。
    for (const record of records) {
      if (record.isError) continue;
      if (record.tool === 'ctf_workspace_write') { this.#recordWrite(record); continue; }
      if (!['ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_list', 'ctf_job_run', 'ctf_http_request', 'ctf_http_batch'].includes(record.tool)) continue;
      const kind: PairState['kind'] = record.tool.startsWith('ctf_http_') ? 'http' : record.tool === 'ctf_job_run' ? 'job' : 'workspace';
      const actions = this.#actionsFor(record, kind);
      if (!actions.length) continue;
      if (record.tool === 'ctf_workspace_read') {
        const cursor = record.args.cursor;
        if (normalizeCursor(cursor) === '0') {
          const path = str(record.args.path) ?? '';
          if (path) this.#readFromStart.set(path, (this.#readFromStart.get(path) ?? 0) + 1);
        }
      }
      for (const action of actions) {
        let actionKey = action.key;
        if (kind === 'job') actionKey += `|written=${this.writtenFingerprint()}`;
        if (kind === 'http' && typeof record.args.body_path === 'string') {
          const written = this.#writtenFiles.get(record.args.body_path);
          if (written) actionKey += `|written_body=${written}`;
        }
        let actionId = this.#actions.get(actionKey);
        if (!actionId) {
          actionId = `act-${++this.#actionSeq}`;
          this.#actions.set(actionKey, actionId);
        }
        const pairKey = `${actionKey}\0${action.resultDigest}`;
        let pair = this.#pairs.get(pairKey);
        if (!pair) {
          pair = {
            actionKey, actionId, tool: record.tool, kind, resultDigest: action.resultDigest,
            label: action.label, ...(action.ref !== undefined ? { ref: action.ref } : {}),
            count: 0, reminded: false, lastSeenCompaction: this.#compactionCount
          };
          this.#pairs.set(pairKey, pair);
        }
        pair.count++;
        pair.label = action.label;
        if (action.ref !== undefined) pair.ref = action.ref;
        const threshold = kind === 'http' ? 3 : 2;
        if (pair.count >= threshold) {
          const crossedCompaction = pair.lastSeenCompaction < this.#compactionCount;
          const eventId = `dup-${++this.#duplicateSeq}`;
          let reminded = false;
          if (!pair.reminded && this.#reminderCount < this.#maxReminders) {
            reminded = true;
            pair.reminded = true;
            this.#reminderCount++;
            const readFromStart = record.tool === 'ctf_workspace_read' ? this.#readFromStart.get(str(record.args.path) ?? '') : undefined;
            this.#pending.push({
              id: eventId, tool: record.tool, kind, label: action.label,
              ...(action.ref !== undefined ? { ref: action.ref } : {}),
              crossedCompaction, compactionAtDetection: this.#compactionCount, threshold,
              occurrence: pair.count, ...(readFromStart !== undefined ? { readFromStart } : {})
            });
          }
          events.push({
            type: 'exploration.duplicate', id: eventId, actionId, tool: record.tool, label: action.label,
            ref: action.ref ?? null, occurrence: pair.count, threshold, reminded, compaction: crossedCompaction,
            ...(record.tool === 'ctf_workspace_read' ? { readFromStart: this.#readFromStart.get(str(record.args.path) ?? '') ?? 0 } : {})
          });
        }
        pair.lastSeenCompaction = this.#compactionCount;
      }
    }
    return events;
  }

  #actionsFor(record: ToolRecordForTracker, kind: PairState['kind']): ToolAuditAction[] {
    if (record.audit?.actions?.length) return record.audit.actions;
    // 直接呼叫 tracker 的呼叫端可能沒帶 audit；提供保守 fallback，真實工具路徑一律用 tools.ts 計算的完整摘要。
    const args = record.args, value = record.value;
    if (record.tool === 'ctf_workspace_read') {
      const path = str(args.path) ?? '';
      return [{ key: `read:${path}:cursor=${normalizeCursor(args.cursor)}`, label: `read ${safePathLabel(path)}`, resultDigest: sha256(JSON.stringify(value)), ref: path }];
    }
    if (record.tool === 'ctf_workspace_search') {
      const path = str(args.path) ?? '';
      return [{ key: `search:${path}:needles=${JSON.stringify(sortedNeedles(args))}`, label: `search ${safePathLabel(path)}`, resultDigest: sha256(JSON.stringify(value)), ...(path ? { ref: path } : {}) }];
    }
    if (record.tool === 'ctf_workspace_list') {
      const path = str(args.path) ?? '';
      return [{ key: `list:${path}`, label: `list ${safePathLabel(path)}`, resultDigest: sha256(JSON.stringify(value)), ...(path ? { ref: path } : {}) }];
    }
    if (record.tool === 'ctf_job_run') {
      if (isObject(value) && (value.state === 'running' || value.reapIncomplete === true)) return [];
      const argv = Array.isArray(args.argv) ? args.argv.filter((item): item is string => typeof item === 'string') : [];
      const job = isObject(value) ? str(value.job) : undefined;
      return [{
        key: `job:argv=${JSON.stringify(argv)}`, label: `job ${safeProgramLabel(argv)}`,
        resultDigest: sha256(JSON.stringify(value)), ...(job ? { ref: job } : {})
      }];
    }
    if (record.tool === 'ctf_http_request') {
      return [this.#httpFallback(args, value)];
    }
    if (record.tool === 'ctf_http_batch') {
      const requests = Array.isArray(args.requests) ? args.requests : [];
      const results = isObject(value) && Array.isArray(value.results) ? value.results : [];
      const actions: ToolAuditAction[] = [];
      results.forEach((result, index) => {
        if (!isObject(result) || result.ok !== true) return;
        const request = isObject(requests[index]) ? requests[index] as Record<string, unknown> : {};
        actions.push(this.#httpFallback(request, result));
      });
      return actions;
    }
    void kind;
    return [];
  }

  #httpFallback(args: Record<string, unknown>, result: unknown): ToolAuditAction {
    const method = typeof args.method === 'string' ? args.method.toUpperCase() : 'GET';
    const url = str(args.url) ?? '';
    let bodyKey = 'body:none';
    if (typeof args.body === 'string') bodyKey = `body:${sha256(Buffer.from(args.body, 'utf8'))}`;
    else if (typeof args.body_base64 === 'string') bodyKey = `body:${sha256(Buffer.from(args.body_base64, 'base64'))}`;
    else if (typeof args.body_path === 'string') {
      const hash = this.#writtenFiles.get(args.body_path);
      bodyKey = `body_path:${args.body_path}${hash ? `:${hash}` : ''}`;
    }
    const key = `http:${method} ${url} headers=${normalizeHeaders(args.headers)} ${bodyKey} redirects=${args.follow_redirects === true} cookies=${args.use_cookies !== false}`;
    const status = isObject(result) && typeof result.status === 'number' ? result.status : 'unknown';
    const bodyPath = isObject(result) ? str(result.bodyPath) : undefined;
    return {
      key, label: httpLabel(args), resultDigest: `${String(status)}:${sha256(JSON.stringify(result))}`,
      ...(bodyPath ? { ref: bodyPath } : {})
    };
  }

  /** 查看（不消耗）可合併送出的提醒：最多 3 項、合計不超過 600 字元。 */
  peekReminder(maxItems = 3, maxChars = 600): { text: string; items: PendingDuplicateReminder[] } | undefined {
    if (!this.#pending.length) return undefined;
    const items: PendingDuplicateReminder[] = [];
    const parts: string[] = [];
    let length = 0;
    for (const item of this.#pending) {
      if (items.length >= maxItems) break;
      const crossed = item.crossedCompaction || item.compactionAtDetection < this.#compactionCount;
      const ref = item.ref ?? item.label;
      const text = crossed
        ? `同一個操作在壓縮前已做過且結果相同（${item.label}，ref: ${ref}）；先寫 ctf_note_write 記錄結論，再決定是否重讀。`
        : item.kind === 'http'
          ? `同一個 HTTP 請求已重複送出且結果相同（${item.label}，ref: ${ref}）；先看既有回應或換變數。`
          : item.kind === 'job'
            ? `同一個 job 操作已重複執行且結果相同（${item.label}，ref: ${ref}）；先確認既有輸出或改寫腳本。`
            : `同一工作區操作已重複且結果相同（${item.label}，ref: ${ref}）；先看既有結果或換參數。`;
      const separator = parts.length ? 1 : 0;
      if (length + separator + text.length > maxChars) {
        if (!parts.length) {
          parts.push(text.slice(0, maxChars));
          items.push(item);
        }
        break;
      }
      parts.push(text);
      items.push(item);
      length += separator + text.length;
    }
    return parts.length ? { text: parts.join('\n'), items } : undefined;
  }

  commitReminder(items: readonly PendingDuplicateReminder[]): void {
    const ids = new Set(items.map(item => item.id));
    for (let i = this.#pending.length - 1; i >= 0; i--) {
      if (ids.has(this.#pending[i]!.id)) this.#pending.splice(i, 1);
    }
  }
}
