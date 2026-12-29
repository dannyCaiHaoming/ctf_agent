/**
 * 靜態探索審計：
 * - ExplorationLedger：每題一份的計畫／結果帳本（狀態鏡像 Notes，只在本 run 有效）。
 * - ActionTracker：依工具參數正規化與完整結果摘要偵測重複操作，產生非阻擋提醒。
 * 兩者都只由 solver 接線；verifier 不建立、不寫入也不注入。
 */
import { createHash } from 'node:crypto';

/** 探索工具與帳本的固定拒絕碼；tools.ts 會轉成模型可見的 denied。 */
export class ExplorationRefused extends Error {
  constructor(readonly code: string) { super(code); }
}

export const EXPLORATION_PLAN_LIMIT = 8;
export const EXPLORATION_GOAL_MAX = 500;
export const EXPLORATION_RATIONALE_MAX = 500;
export const EXPLORATION_PREMISE_MAX = 300;
export const EXPLORATION_CANDIDATE_ACTION_MAX = 300;
export const EXPLORATION_EXPECTED_SIGNAL_MAX = 300;
export const EXPLORATION_SUMMARY_MAX = 500;
export const EXPLORATION_EVIDENCE_MAX_ITEMS = 16;
export const EXPLORATION_EVIDENCE_ITEM_MAX = 200;
export const EXPLORATION_SUPERSEDES_MAX = 16;
export const EXPLORATION_CONTEXT_MAX_ENTRIES = 12;
export const EXPLORATION_CONTEXT_MAX_BYTES = 6 * 1024;

export type ExplorationCost = 'low' | 'medium' | 'high';
export type ExplorationRisk = 'none' | 'low' | 'medium' | 'high';
export type ExplorationStatus = 'planned' | 'confirmed' | 'refuted' | 'inconclusive';
export type ExplorationOutcome = Exclude<ExplorationStatus, 'planned'>;

export interface ExplorationCandidate {
  action: string;
  expected_signal: string;
  cost: ExplorationCost;
  risk: ExplorationRisk;
  reversible?: boolean;
}

export interface ExplorationEntry {
  id: string;
  goal: string;
  candidates: ExplorationCandidate[];
  chosenIndex: number;
  rationale: string;
  premise?: string;
  status: ExplorationStatus;
  summary?: string;
  evidence?: string[];
  supersedes: string[];
  supersededBy: string | null;
  at: string;
  resolvedAt?: string;
}

/** 給工具回傳與壓縮注入用的精簡摘要；不含完整候選陣列。 */
export interface ExplorationSummary {
  id: string;
  goal: string;
  chosen: ExplorationCandidate;
  rationale: string;
  premise?: string;
  status: ExplorationStatus;
  summary?: string;
  evidence: string[];
  supersedes: string[];
  at: string;
  resolvedAt?: string;
}

export interface ExplorationPlanInput {
  goal: string;
  candidates: ExplorationCandidate[];
  chosen_index: number;
  rationale: string;
  premise?: string;
}

export interface ExplorationResultInput {
  id: string;
  outcome: ExplorationOutcome;
  summary: string;
  evidence?: string[];
  supersedes?: string[];
}

const COSTS: readonly ExplorationCost[] = ['low', 'medium', 'high'];
const RISKS: readonly ExplorationRisk[] = ['none', 'low', 'medium', 'high'];
const OUTCOMES: readonly ExplorationOutcome[] = ['confirmed', 'refuted', 'inconclusive'];
const ID_PATTERN = /^exp-\d+$/;
const isString = (value: unknown): value is string => typeof value === 'string';

function checkLength(value: unknown, max: number, code: string, required = true): string {
  if (!isString(value) || (required && value.length === 0) || value.length > max) throw new ExplorationRefused(code);
  return value;
}

/**
 * 每題探索帳本。plan 次數上限 8；active 定義為未被 supersede（包含 refuted／inconclusive／planned）。
 * 物件只存放摘要，原文仍留在對話與筆記；不進跨 run Experience。
 */
export class ExplorationLedger {
  readonly #entries: ExplorationEntry[] = [];
  readonly #byId = new Map<string, ExplorationEntry>();
  #plans = 0;

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  get planCount(): number { return this.#plans; }
  get activeCount(): number { return this.activeEntries().length; }

  plan(input: ExplorationPlanInput): ExplorationEntry {
    if (this.#plans >= EXPLORATION_PLAN_LIMIT) throw new ExplorationRefused('exploration plan limit (max 8)');
    const goal = checkLength(input.goal, EXPLORATION_GOAL_MAX, 'exploration goal');
    const rationale = checkLength(input.rationale, EXPLORATION_RATIONALE_MAX, 'exploration rationale');
    const premise = input.premise === undefined ? undefined : checkLength(input.premise, EXPLORATION_PREMISE_MAX, 'exploration premise', false);
    if (!Array.isArray(input.candidates) || input.candidates.length < 3 || input.candidates.length > 5) throw new ExplorationRefused('exploration candidates (3..5)');
    if (!Number.isInteger(input.chosen_index) || input.chosen_index < 0 || input.chosen_index >= input.candidates.length) {
      throw new ExplorationRefused('exploration chosen_index out of range');
    }
    const candidates: ExplorationCandidate[] = input.candidates.map(candidate => {
      if (!candidate || typeof candidate !== 'object') throw new ExplorationRefused('exploration candidate');
      const action = checkLength(candidate.action, EXPLORATION_CANDIDATE_ACTION_MAX, 'exploration candidate action');
      const expected_signal = checkLength(candidate.expected_signal, EXPLORATION_EXPECTED_SIGNAL_MAX, 'exploration expected_signal');
      if (!COSTS.includes(candidate.cost)) throw new ExplorationRefused('exploration candidate cost');
      if (!RISKS.includes(candidate.risk)) throw new ExplorationRefused('exploration candidate risk');
      if (candidate.reversible !== undefined && typeof candidate.reversible !== 'boolean') throw new ExplorationRefused('exploration candidate reversible');
      return {
        action, expected_signal, cost: candidate.cost, risk: candidate.risk,
        ...(candidate.reversible !== undefined ? { reversible: candidate.reversible } : {})
      };
    });
    const id = `exp-${++this.#plans}`;
    const entry: ExplorationEntry = {
      id, goal, candidates, chosenIndex: input.chosen_index, rationale,
      ...(premise !== undefined ? { premise } : {}),
      status: 'planned', supersedes: [], supersededBy: null, at: this.now()
    };
    this.#entries.push(entry);
    this.#byId.set(id, entry);
    return entry;
  }

  result(input: ExplorationResultInput): ExplorationEntry & { entry: ExplorationEntry; superseded: string[] } {
    if (!isString(input.id) || !ID_PATTERN.test(input.id)) throw new ExplorationRefused('exploration result id');
    const entry = this.#byId.get(input.id);
    if (!entry) throw new ExplorationRefused('exploration result id not found');
    if (entry.status !== 'planned') throw new ExplorationRefused('exploration already resolved');
    if (entry.supersededBy !== null) throw new ExplorationRefused('exploration already superseded');
    if (!OUTCOMES.includes(input.outcome)) throw new ExplorationRefused('exploration outcome');
    const summary = checkLength(input.summary, EXPLORATION_SUMMARY_MAX, 'exploration summary');
    if (input.evidence !== undefined) {
      if (!Array.isArray(input.evidence) || input.evidence.length > EXPLORATION_EVIDENCE_MAX_ITEMS) throw new ExplorationRefused('exploration evidence');
      for (const item of input.evidence) {
        if (!isString(item) || item.length === 0 || item.length > EXPLORATION_EVIDENCE_ITEM_MAX) throw new ExplorationRefused('exploration evidence');
      }
    }
    const rawSupersedes = input.supersedes ?? [];
    if (!Array.isArray(rawSupersedes) || rawSupersedes.length > EXPLORATION_SUPERSEDES_MAX) throw new ExplorationRefused('exploration supersedes');
    const supersedes: string[] = [];
    for (const targetId of rawSupersedes) {
      if (!isString(targetId) || !ID_PATTERN.test(targetId)) throw new ExplorationRefused('exploration supersedes');
      if (targetId === entry.id) throw new ExplorationRefused('exploration supersedes self');
      const target = this.#byId.get(targetId);
      if (!target) throw new ExplorationRefused('exploration supersedes unknown id');
      if (target.supersededBy !== null) throw new ExplorationRefused('exploration supersedes already superseded');
      if (!supersedes.includes(targetId)) supersedes.push(targetId);
    }
    for (const targetId of supersedes) {
      const target = this.#byId.get(targetId)!;
      if (target.id === entry.id) throw new ExplorationRefused('exploration supersedes self');
      target.supersededBy = entry.id;
    }
    entry.status = input.outcome;
    entry.summary = summary;
    entry.evidence = input.evidence ? [...input.evidence] : [];
    entry.supersedes = supersedes;
    entry.resolvedAt = this.now();
    // 同時提供欄位展開與 {entry, superseded}：呼叫端可直接讀 entry 欄位，也可取被取代清單。
    return { ...entry, entry, superseded: [...supersedes] };
  }

  get(id: string): ExplorationEntry | undefined { return this.#byId.get(id); }

  private activeEntries(): ExplorationEntry[] {
    return this.#entries.filter(entry => entry.supersededBy === null);
  }

  #summary(entry: ExplorationEntry): ExplorationSummary {
    const chosen = entry.candidates[entry.chosenIndex] ?? entry.candidates[0]!;
    return {
      id: entry.id, goal: entry.goal, chosen, rationale: entry.rationale,
      ...(entry.premise !== undefined ? { premise: entry.premise } : {}),
      status: entry.status,
      ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
      evidence: entry.evidence ?? [], supersedes: entry.supersedes, at: entry.at,
      ...(entry.resolvedAt !== undefined ? { resolvedAt: entry.resolvedAt } : {})
    };
  }

  /** 最新最多 `limit` 筆（預設 12）未被 supersede 的摘要，依建立順序回傳。 */
  active(limit = EXPLORATION_CONTEXT_MAX_ENTRIES): ExplorationSummary[] {
    if (!Number.isInteger(limit) || limit <= 0) return [];
    return this.activeEntries().slice(-limit).map(entry => this.#summary(entry));
  }

  /** 工具回傳用：排除目前操作的那一筆，最多 `limit` 筆摘要。 */
  recentActive(excludeId: string | undefined, limit = 8): ExplorationSummary[] {
    return this.activeEntries().filter(entry => entry.id !== excludeId).slice(-limit).map(entry => this.#summary(entry));
  }
}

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

  ingest(rawRecords: ToolRecordForTracker | readonly ToolRecordForTracker[]): DuplicateTraceEvent[] {
    const records: readonly ToolRecordForTracker[] = Array.isArray(rawRecords) ? rawRecords : [rawRecords as ToolRecordForTracker];
    // 先處理成功的寫檔，讓同批 job／body_path 的指紋反映最新內容。
    for (const record of records) {
      if (record.isError || record.tool !== 'ctf_workspace_write') continue;
      const value = isObject(record.value) ? record.value : {};
      const path = str(value.path) ?? str(record.args.path);
      let hash = str(value.sha256);
      if (!hash && typeof record.args.content === 'string') {
        hash = sha256(Buffer.from(record.args.content, record.args.encoding === 'base64' ? 'base64' : 'utf8'));
      }
      if (path && hash) this.#writtenFiles.set(path, hash);
    }
    const events: DuplicateTraceEvent[] = [];
    for (const record of records) {
      if (record.isError) continue;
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

export interface FormattedExplorationContext {
  text: string;
  includedIds: string[];
  omittedCount: number;
}

/** 壓縮後放回上下文的有效探索摘要：最新 12 筆、總長不超過 6 KiB；只回報實際進文字的 id。 */
export function formatExplorationContext(summaries: readonly ExplorationSummary[], maxEntries = EXPLORATION_CONTEXT_MAX_ENTRIES, maxBytes = EXPLORATION_CONTEXT_MAX_BYTES): FormattedExplorationContext | undefined {
  if (!summaries.length) return undefined;
  const selected = summaries.slice(-maxEntries);
  const entries = selected.map(entry => {
    const action = entry.chosen.action ? `｜動作：${entry.chosen.action}` : '';
    const premise = entry.premise ? `｜前提：${entry.premise}` : '';
    const summary = entry.summary ? `：${entry.summary}` : '';
    const evidence = entry.evidence.length ? `（證據：${entry.evidence.join('、')}）` : '';
    return { id: entry.id, line: `- ${entry.id} [${entry.status}] ${entry.goal}${action}${premise}${summary}${evidence}` };
  });
  const header = '先前的對話已壓縮。以下是仍有效的探索紀錄：';
  const omittedNote = (count: number): string => `…另有 ${count} 筆較舊探索紀錄因長度上限未列出`;
  const build = (list: readonly { id: string; line: string }[], omitted: number): string =>
    [header, ...list.map(item => item.line), ...(omitted > 0 ? [omittedNote(omitted)] : [])].join('\n');
  const full = build(entries, 0);
  if (Buffer.byteLength(full) <= maxBytes) return { text: full, includedIds: entries.map(entry => entry.id), omittedCount: 0 };
  let chosen: { id: string; line: string }[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const candidate = [entries[i]!, ...chosen];
    if (Buffer.byteLength(build(candidate, entries.length - candidate.length)) <= maxBytes) chosen = candidate;
    else break;
  }
  if (!chosen.length) {
    const newest = entries.at(-1)!;
    const omitted = entries.length - 1;
    let line = newest.line;
    const suffix = '…';
    while (line.length > 1 && Buffer.byteLength(build([{ ...newest, line: `${line}${suffix}` }], omitted)) > maxBytes) line = line.slice(0, -1);
    chosen = [{ id: newest.id, line: `${line}${suffix}` }];
  }
  let text = build(chosen, entries.length - chosen.length);
  if (Buffer.byteLength(text) > maxBytes) {
    // 只有 header／極小上限時才會走到這裡；按字元截到 byte 上限，不留半個多位元組字元。
    let end = text.length;
    while (end > 0 && Buffer.byteLength(text.slice(0, end)) > maxBytes) end--;
    text = text.slice(0, end);
  }
  // 只有實際出現在文字裡的 id 才算已注入，避免 trace 把被省略的舊條目標成送達。
  const included = chosen.filter(item => text.includes(`- ${item.id} [`));
  return { text, includedIds: included.map(item => item.id), omittedCount: entries.length - included.length };
}
