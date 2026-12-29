/**
 * 兩種記憶：
 * - 題內筆記 `Notes`：模型自己寫，只在本 run 有效；壓縮後把仍有效的條目重新注入上下文。
 * - 跨 run 經驗 `Experience`：收尾時（需設定開啟）把去敏筆記存成 JSONL，之後以關鍵詞命中數搜尋。沒有向量檢索。
 * 兩者都是參考資料，不是證據，也不能改變任何題目的完成狀態。
 */
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Redactor } from './trace.js';

/** `next` 是打算做的下一步：壓縮後排在最前，完成後以 `supersedes` 更新。 */
export const NOTE_KINDS = ['fact', 'hypothesis', 'refuted', 'question', 'candidate', 'next'] as const;
export type NoteKind = typeof NOTE_KINDS[number];
export interface Note { id: string; kind: NoteKind; text: string; evidence: string[]; supersedes: string[]; supersededBy: string | null; at: string }

export class Notes {
  readonly #notes = new Map<string, Note>();

  write(input: { kind: NoteKind; text: string; evidence?: string[]; supersedes?: string[] }): Note {
    const supersedes = [...new Set(input.supersedes ?? [])];
    for (const id of supersedes) {
      const old = this.#notes.get(id);
      if (!old) throw new Error(`note ${id} does not exist`);
      if (old.supersededBy) throw new Error(`note ${id} was already superseded by ${old.supersededBy}`);
    }
    const note: Note = { id: `note-${this.#notes.size + 1}`, kind: input.kind, text: input.text, evidence: input.evidence ?? [], supersedes, supersededBy: null, at: new Date().toISOString() };
    for (const id of supersedes) this.#notes.get(id)!.supersededBy = note.id;
    this.#notes.set(note.id, note);
    return note;
  }
  read(query: { kind?: NoteKind; includeSuperseded?: boolean } = {}): Note[] {
    return [...this.#notes.values()].filter(n => (!query.kind || n.kind === query.kind) && (query.includeSuperseded || !n.supersededBy));
  }
}

export interface ExperienceEntry { id: string; run: string; challenge: string; title: string | null; solved: boolean; at: string; notes: { kind: NoteKind; text: string }[] }
export interface ExperienceHit { id: string; score: number; title: string | null; solved: boolean; snippet: string }

/** 跨 run 保存前的額外去敏：除了 trace 的規則，還拿掉 flag 形狀的字串與 `password=…` 之類的賦值。 */
const scrub = (redactor: Redactor, text: string) => redactor.text(text)
  .replace(/\b[A-Za-z0-9_]{0,24}\{[^{}\r\n]{4,}\}/g, '[redacted:flag]')
  .replace(/((?:cookie|password|passwd|secret|api[_-]?key|token)\s*[=:]\s*)[^\s,;"']+/gi, '$1[redacted]');
/** 英數詞與中日韓字元的雙字組；中文沒有空白分詞。 */
const terms = (text: string): string[] => [...new Set((text.toLowerCase().match(/[a-z0-9][a-z0-9_.+-]*|[\u3400-\u9fff]+/g) ?? [])
  .flatMap(word => /^[\u3400-\u9fff]{3,}$/.test(word) ? Array.from(word).slice(1).map((c, i) => word[i]! + c) : [word]))];

export class Experience {
  constructor(readonly path: string, private readonly redactor: Redactor) {}

  async #load(): Promise<ExperienceEntry[]> {
    let raw: string;
    try { raw = await readFile(this.path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    return raw.split('\n').flatMap(line => { try { return line ? [JSON.parse(line) as ExperienceEntry] : []; } catch { return []; } });
  }

  /** 分數是命中的不同查詢詞數。同一題的舊紀錄不回傳，避免單題解法回流到同一題的求解。 */
  async search(query: string, challenge: string, limit = 5): Promise<{ entriesSearched: number; hits: ExperienceHit[] }> {
    const wanted = terms(query), entries = (await this.#load()).filter(e => e.challenge !== challenge);
    const hits = entries.flatMap(entry => {
      const text = entry.notes.map(n => `[${n.kind}] ${n.text}`).join('\n'), found = terms(`${entry.title ?? ''} ${text}`);
      const score = wanted.filter(t => found.includes(t)).length;
      return score ? [{ id: entry.id, score, title: entry.title, solved: entry.solved, snippet: text.slice(0, 400) }] : [];
    });
    return { entriesSearched: entries.length, hits: hits.sort((a, b) => b.score - a.score).slice(0, limit) };
  }

  async read(id: string, challenge: string): Promise<ExperienceEntry> {
    const entry = (await this.#load()).find(e => e.id === id && e.challenge !== challenge);
    if (!entry) throw new Error('experience entry not found');
    return entry;
  }

  /** 候選答案一律不存；`next` 只對本次求解有意義，也不存。沒有可保存的筆記時回傳 undefined。 */
  async save(input: { run: string; challenge: string; title: string | null; solved: boolean; notes: Note[] }): Promise<ExperienceEntry | undefined> {
    const notes = input.notes.filter(n => n.kind !== 'candidate' && n.kind !== 'next').map(n => ({ kind: n.kind, text: scrub(this.redactor, n.text) }));
    if (!notes.length) return undefined;
    const entry: ExperienceEntry = { id: randomUUID(), run: input.run, challenge: input.challenge, title: input.title, solved: input.solved, at: new Date().toISOString(), notes };
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, JSON.stringify(entry) + '\n', { mode: 0o600 });
    return entry;
  }
}
