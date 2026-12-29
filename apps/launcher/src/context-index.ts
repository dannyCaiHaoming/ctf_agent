/**
 * Solver 的 run-local 回查索引：壓縮後仍能依精確 handle 找回讀過的檔案、job 與 HTTP 回應。
 * 記憶體內容是權威；`work/.ctf-context.json` 只是供模型按需讀取的快取，模型改寫它不影響宿主投影。
 * 只由 solver 建立；verifier 不建立。
 */
import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRedactor, type Redactor } from './trace.js';
import { CONTEXT_INDEX_NAME, CONTEXT_INDEX_PATH } from './workspace-tools.js';

export const CONTEXT_INDEX_MAX_BYTES = 64 * 1024;
const LIMITS = { readFiles: 100, jobs: 200, httpResponses: 100 } as const;
const LABEL_MAX_CHARS = 200;

export interface IndexedReadFile { path: string; size: number; nextCursor: string | null }
/** `state`／`exitCode` 是最後一次 run、read 或 cancel 回傳的觀察值，不代表當下狀態。 */
export interface IndexedJob { job: string; label: string; state: string; exitCode: number | null }
export interface IndexedHttpResponse { resource: string; label: string; status: number; bodyPath: string }
export interface ContextIndexSnapshot { readFiles: IndexedReadFile[]; jobs: IndexedJob[]; httpResponses: IndexedHttpResponse[] }
export interface ContextIndexRecord { tool: string; args: Record<string, unknown>; isError: boolean; value?: unknown }

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const clipLabel = (text: string): string => text.length <= LABEL_MAX_CHARS ? text : Array.from(text).slice(0, LABEL_MAX_CHARS).join('');

/** 依最後觀察順序保存；同一 handle 再出現就移到最新，超量時淘汰最舊者並計數。 */
class Section<T extends object> {
  readonly #entries = new Map<string, { seq: number; value: T }>();
  omitted = 0;
  constructor(private readonly limit: number) {}

  get(key: string): T | undefined { return this.#entries.get(key)?.value; }
  set(key: string, value: T, seq: number): void {
    this.#entries.delete(key);
    this.#entries.set(key, { seq, value });
    if (this.#entries.size > this.limit) this.dropOldest();
  }
  oldestSeq(): number { return this.#entries.values().next().value?.seq ?? Number.MAX_SAFE_INTEGER; }
  dropOldest(): boolean {
    const key = this.#entries.keys().next().value;
    if (key === undefined) return false;
    this.#entries.delete(key);
    this.omitted++;
    return true;
  }
  values(): T[] { return [...this.#entries.values()].map(entry => ({ ...entry.value })); }
}

export class RunContextIndex {
  readonly #readFiles = new Section<IndexedReadFile>(LIMITS.readFiles);
  readonly #jobs = new Section<IndexedJob>(LIMITS.jobs);
  readonly #http = new Section<IndexedHttpResponse>(LIMITS.httpResponses);
  readonly #redactor: Redactor;
  #seq = 0;
  #dirty = false;
  #flushFailed = false;

  constructor(private readonly workDir: string, secrets: readonly string[]) {
    this.#redactor = createRedactor(secrets);
  }

  /** 只取成功結果裡的回查欄位；label 由安全原始欄位重建，不沿用已截斷的 audit label。 */
  ingest(records: readonly ContextIndexRecord[]): void {
    for (const { tool, args, isError, value } of records) {
      if (isError || !isObject(value)) continue;
      if (tool === 'ctf_workspace_read') this.#addReadFile(args, value);
      else if (tool === 'ctf_job_run' || tool === 'ctf_job_read' || tool === 'ctf_job_cancel') this.#addJob(args, value);
      else if (tool === 'ctf_http_request') this.#addHttpResponse(args, value);
      else if (tool === 'ctf_http_batch' && Array.isArray(value.results)) {
        const requests = Array.isArray(args.requests) ? args.requests : [];
        value.results.forEach((result, i) => {
          if (isObject(result) && result.ok === true) this.#addHttpResponse(isObject(requests[i]) ? requests[i] : {}, result);
        });
      }
    }
    this.#trim();
  }

  snapshot(): ContextIndexSnapshot {
    return { readFiles: this.#readFiles.values(), jobs: this.#jobs.values(), httpResponses: this.#http.values() };
  }

  /** 以 temp + rename 覆寫；沒有新記錄就不寫。只把第一次落盤失敗拋給呼叫端記錄，記憶體索引照常使用。 */
  async flush(): Promise<void> {
    if (!this.#dirty) return;
    const path = join(this.workDir, CONTEXT_INDEX_NAME), temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, this.#serialize(), { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
      this.#dirty = false;
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      if (this.#flushFailed) return;
      this.#flushFailed = true;
      throw error;
    }
  }

  #put<T extends object>(section: Section<T>, key: string, value: T): void {
    section.set(key, value, ++this.#seq);
    this.#dirty = true;
  }

  #addReadFile(args: Record<string, unknown>, value: Record<string, unknown>): void {
    const path = str(value.path) ?? str(args.path);
    if (!path || path === CONTEXT_INDEX_PATH || typeof value.size !== 'number') return;
    this.#put(this.#readFiles, path, { path: this.#redactor.text(path), size: value.size, nextCursor: str(value.nextCursor) ?? null });
  }

  #addJob(args: Record<string, unknown>, value: Record<string, unknown>): void {
    const job = str(value.job), state = str(value.state);
    if (!job || !state) return;
    // 只有 run 帶 argv；read／cancel 沿用既有 label。取 argv[0] 的程式名，不含其餘參數。
    let label = this.#jobs.get(job)?.label;
    if (label === undefined) {
      const program = Array.isArray(args.argv) ? str(args.argv[0]) ?? '' : '';
      label = clipLabel(this.#redactor.text(program).split('/').pop()!.split('?')[0]!) || 'program';
    }
    this.#put(this.#jobs, job, { job, label, state, exitCode: typeof value.exitCode === 'number' ? value.exitCode : null });
  }

  #addHttpResponse(request: Record<string, unknown>, result: Record<string, unknown>): void {
    const resource = str(result.resource), bodyPath = str(result.bodyPath);
    if (!resource || !bodyPath || typeof result.status !== 'number') return;
    let location = '';
    try {
      const url = new URL(str(request.url) ?? '');
      location = ` ${url.origin}${url.pathname}`;
    } catch { /* 無法解析時只留方法，不退回原始字串（可能含 query）。 */ }
    const label = clipLabel(this.#redactor.text(`${str(request.method)?.toUpperCase() ?? 'GET'}${location}`));
    this.#put(this.#http, resource, { resource, label, status: result.status, bodyPath: this.#redactor.text(bodyPath) });
  }

  /** 整份超過上限時跨類別淘汰最舊的記錄，檔案永遠是完整 JSON。 */
  #trim(): void {
    while (Buffer.byteLength(this.#serialize()) > CONTEXT_INDEX_MAX_BYTES) {
      const [oldest] = [this.#readFiles, this.#jobs, this.#http].sort((a, b) => a.oldestSeq() - b.oldestSeq());
      if (!oldest!.dropOldest()) return;
    }
  }

  #serialize(): string {
    return `${JSON.stringify({
      note: 'jobs[].state 與 exitCode 是最後觀察值（last observed）',
      omitted: { readFiles: this.#readFiles.omitted, jobs: this.#jobs.omitted, httpResponses: this.#http.omitted },
      readFiles: this.#readFiles.values(), jobs: this.#jobs.values(), httpResponses: this.#http.values()
    }, null, 1)}\n`;
  }
}
