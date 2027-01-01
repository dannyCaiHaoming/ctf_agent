/**
 * 一次 run 的完整紀錄：`trace.jsonl` 依發生順序逐行追加事件，`blobs.jsonl` 存放以內容雜湊去重的大塊內容。
 * 事件裡的 `{"$blob": "<sha256>"}` 指向後者，`loadTrace` 會完整還原，所以引用不會讓內容消失。
 *
 * 同步追加：事件寫入後才繼續執行，行程中途死亡也留得住先前的紀錄。寫入失敗就停止 run，
 * 不讓一次沒有紀錄的執行看起來正常。
 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const TRACE_FILE = 'trace.jsonl';
export const BLOB_FILE = 'blobs.jsonl';
/** 超過這個長度的字串改存引用，讓 trace.jsonl 逐行可讀。 */
const INLINE_CHARS = 4096;

export interface BlobRef { $blob: string }
export interface TraceEvent { seq: number; at: string; type: string; [key: string]: unknown }

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const isBlobRef = (v: unknown): v is BlobRef => isObject(v) && Object.keys(v).length === 1 && typeof v.$blob === 'string' && /^[0-9a-f]{64}$/.test(v.$blob);

// -- 去敏 --------------------------------------------------------------------------------------------------------

const SECRET_NAME = '(?:proxy-)?authorization|(?:set-)?cookie2?|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|private[-_]?key|secret|password|passwd';
const SECRET_KEY = new RegExp(`^(?:${SECRET_NAME})$`, 'i');
/** 字串裡的 JSON 欄位（引號可能再被跳脫一層）與標頭行。 */
const QUOTED_FIELD = new RegExp(`((?:\\\\*["'])(${SECRET_NAME})(?:\\\\*["'])\\s*:\\s*)(\\\\*)(["'])((?:(?!\\3\\4)[^\\r\\n])*)\\3\\4`, 'gi');
const HEADER_LINE = /(^|[\r\n]|\\r\\n|\\n|["'])((?:proxy-)?authorization|(?:set-)?cookie|x-api-key)(\s*:\s*)(?!\s*\\*["'[{])([^\r\n"'\\]+)/gi;
const AUTH_VALUE = /\b(Bearer|Basic)\s+[A-Za-z0-9+/=._~-]{8,}/g;

export interface Redactor { value<T>(input: T): { value: T; count: number }; text(input: string): string }

/** 已知秘密逐字替換；另外遮蔽憑證性質的欄位、標頭與 Bearer/Basic 值。每處都留下 `[redacted:…]` 標記。 */
export function createRedactor(secrets: readonly string[]): Redactor {
  // 長的先換，避免短秘密是長秘密的一部分時留下尾巴。跳脫後的寫法也要換，因為秘密可能出現在 JSON 字串裡。
  const known = [...new Set(secrets.filter(Boolean).flatMap(s => [s, JSON.stringify(s).slice(1, -1), encodeURIComponent(s)]))].sort((a, b) => b.length - a.length);
  let count = 0;
  const text = (input: string): string => {
    let s = input;
    for (const secret of known) if (s.includes(secret)) { count += s.split(secret).length - 1; s = s.split(secret).join('[redacted:credential]'); }
    return s.replace(QUOTED_FIELD, (all, head: string, name: string, esc: string, quote: string, value: string) => {
      if (!value || value.startsWith('[redacted:')) return all;
      count++; return `${head}${esc}${quote}[redacted:${name.toLowerCase()}]${esc}${quote}`;
    }).replace(HEADER_LINE, (all, start: string, name: string, colon: string, value: string) => {
      if (value.startsWith('[redacted:')) return all;
      count++; return `${start}${name}${colon}[redacted:${name.toLowerCase()}]`;
    }).replace(AUTH_VALUE, (_all, scheme: string) => { count++; return `${scheme} [redacted:credential]`; });
  };
  const walk = (value: unknown, key: string): unknown => {
    if (typeof value === 'string' || typeof value === 'number') {
      if (SECRET_KEY.test(key) && value !== '' && !String(value).startsWith('[redacted:')) { count++; return `[redacted:${key.toLowerCase()}]`; }
      return typeof value === 'string' ? text(value) : value;
    }
    if (Array.isArray(value)) return value.map(item => walk(item, key));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
    return value;
  };
  return {
    text,
    value<T>(input: T) { count = 0; const value = walk(input, '') as T; return { value, count }; }
  };
}

// -- 寫入 --------------------------------------------------------------------------------------------------------

export class Trace {
  readonly #events: number;
  readonly #blobs: number;
  readonly #known = new Set<string>();
  readonly #redactor: Redactor;
  #seq = 0;
  /** 已存成引用、但還沒歸到事件的遮蔽處數。 */
  #blobRedactions = 0;
  #failure: Error | undefined;
  /** 第一次寫入失敗時通知，讓 run 停止。 */
  onFailure: ((error: Error) => void) | undefined;

  constructor(readonly directory: string, secrets: readonly string[]) {
    this.#redactor = createRedactor(secrets);
    this.#events = openSync(join(directory, TRACE_FILE), 'ax', 0o600);
    try { this.#blobs = openSync(join(directory, BLOB_FILE), 'ax', 0o600); }
    catch (error) { closeSync(this.#events); throw error; }
  }

  get failure(): Error | undefined { return this.#failure; }

  /** 強制存成引用，用於會在多次請求重複出現的內容（訊息、工具定義、system prompt）。 */
  blob(value: unknown): BlobRef {
    const redacted = this.#redactor.value(value);
    this.#blobRedactions += redacted.count;
    return this.#store(this.#pack(redacted.value, true));
  }

  /** 追加一個事件並回傳序號；`redactions` 是本事件（含它引用的內容）被遮蔽的處數，大於 0 代表內容不是逐字原文。 */
  event(type: string, data: Record<string, unknown>): number {
    if (this.#failure) throw this.#failure;
    const { value, count: inline } = this.#redactor.value(data), count = inline + this.#blobRedactions;
    this.#blobRedactions = 0;
    const seq = ++this.#seq;
    const packed = this.#pack(value, false) as Record<string, unknown>;
    this.#write(this.#events, { seq, at: new Date().toISOString(), type, ...packed, ...(count ? { redactions: count } : {}) });
    return seq;
  }

  close(): void {
    try { closeSync(this.#events); }
    finally { closeSync(this.#blobs); }
  }

  #pack(value: unknown, top: boolean): unknown {
    if (typeof value === 'string') return value.length > INLINE_CHARS && !top ? this.#store(value) : value;
    if (Array.isArray(value)) return value.map(item => this.#pack(item, false));
    if (isObject(value)) return isBlobRef(value) ? value : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.#pack(v, false)]));
    return value;
  }

  #store(value: unknown): BlobRef {
    const id = createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex');
    if (!this.#known.has(id)) {
      this.#write(this.#blobs, { id, value });
      this.#known.add(id);
    }
    return { $blob: id };
  }

  #write(fd: number, record: unknown): void {
    if (this.#failure) throw this.#failure;
    const bytes = Buffer.from(JSON.stringify(record) + '\n');
    try {
      for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset);
    } catch (cause) {
      this.#failure = new Error('trace_write_failed', { cause });
      this.onFailure?.(this.#failure);
      throw this.#failure;
    }
  }
}

// -- 讀回 --------------------------------------------------------------------------------------------------------

export interface LoadedTrace {
  events: TraceEvent[];
  /** 展開引用；找不到的內容以 `[missing blob …]` 標示，不當成空值。 */
  resolve(value: unknown): unknown;
  /** 最後一行寫到一半（行程中途死亡）時為 true。 */
  truncated: boolean;
}

function readLines(path: string): { rows: unknown[]; truncated: boolean } {
  const lines = readFileSync(path, 'utf8').split('\n');
  const tail = lines.pop();
  return { rows: lines.filter(Boolean).map(line => JSON.parse(line) as unknown), truncated: !!tail };
}

export function loadTrace(directory: string): LoadedTrace {
  const events = readLines(join(directory, TRACE_FILE)), stored = readLines(join(directory, BLOB_FILE));
  const blobs = new Map((stored.rows as { id: string; value: unknown }[]).map(row => [row.id, row.value]));
  const resolve = (value: unknown): unknown => {
    if (isBlobRef(value)) return blobs.has(value.$blob) ? resolve(blobs.get(value.$blob)) : `[missing blob ${value.$blob}]`;
    if (Array.isArray(value)) return value.map(resolve);
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v)]));
    return value;
  };
  return { events: events.rows as TraceEvent[], resolve, truncated: events.truncated || stored.truncated };
}
