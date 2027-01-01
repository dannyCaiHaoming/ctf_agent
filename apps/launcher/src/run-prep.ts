// Run preparation: before the engine starts, check this run's challenge and pin its materials into
// workspace/<id>/materials/. Everything is validated first and written afterwards, so a rejected run
// leaves nothing under workspace/. Any failure rejects this run (Blocked).
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { basename, join } from 'node:path';
import { Blocked } from './blocked.js';
import type { Challenge } from './challenges.js';
import { createRedactor } from './trace.js';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

interface Reachability { checkedAt: string; reachable: boolean; timeoutMs: number; error?: string }
interface Pinned { name: string; source: string | null; sha256: string; bytes: number; content: Buffer }

/** One TCP connect, closed immediately, nothing sent. An aborted signal closes the socket and rejects. */
export function checkReachable(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<Reachability> {
  return new Promise((done, fail) => {
    signal?.throwIfAborted();
    const checkedAt = new Date().toISOString();
    const socket = connect({ host, port });
    const settle = () => { signal?.removeEventListener('abort', cancel); socket.destroy(); };
    const cancel = () => { settle(); fail(signal!.reason); };
    const finish = (reachable: boolean, error?: string) => { settle(); done({ checkedAt, reachable, timeoutMs, ...(error ? { error } : {}) }); };
    signal?.addEventListener('abort', cancel, { once: true });
    socket.setTimeout(timeoutMs, () => finish(false, 'timeout'));
    socket.once('connect', () => finish(true));
    socket.once('error', e => finish(false, (e as NodeJS.ErrnoException).code ?? e.message));
  });
}

async function collect(challenge: Challenge, secrets: readonly string[]): Promise<Pinned[]> {
  const files: Array<{ name: string; source: string | null; content: Buffer }> = [];
  const seen = new Set<string>();
  if (challenge.statement) {
    const { file, text } = challenge.statement;
    files.push({ name: 'statement.md', source: file ?? null, content: file ? await readFile(file) : Buffer.from(text!) });
    seen.add('statement.md');
  }
  for (const source of challenge.materials) {
    const name = basename(source);
    if (name.startsWith('.')) throw new Blocked(`challenge ${challenge.id}: material name must not start with ".": ${name}`);
    if (seen.has(name.toLowerCase()) || name.toLowerCase() === 'statement.md') throw new Blocked(`challenge ${challenge.id}: duplicate or reserved material name: ${name}`);
    seen.add(name.toLowerCase());
    files.push({ name, source, content: await readFile(source) });
  }
  for (const file of files) {
    if (secrets.some(s => s && file.content.includes(Buffer.from(s)))) throw new Blocked(`challenge ${challenge.id}: control credential found in ${file.name}`);
  }
  return files.map(f => ({ ...f, sha256: sha256(f.content), bytes: f.content.length }));
}

/** 題面明寫的答案格式（例如 `demo{...}`）；抽不到就是 null，不做猜測。 */
export interface AnswerFormat { prefix: string; pattern: RegExp }

const ANSWER_FORMAT_KEYWORDS = /(?:格式|format|flag|答案)/i;
const ANSWER_FORMAT_SOURCE = String.raw`\b([A-Za-z][A-Za-z0-9_-]{0,31})\{[^{}\s]{1,64}\}`;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 從題面抽第一個「關鍵詞附近、形如 prefix{...}」的答案格式；只認題面明寫的樣式。
 * 以匹配位置前後 120 字內是否有「格式／format／flag／答案」判定，避免跨句誤抓。
 */
export function extractAnswerFormat(statement: string): AnswerFormat | null {
  if (!statement) return null;
  for (const match of statement.matchAll(new RegExp(ANSWER_FORMAT_SOURCE, 'g'))) {
    const index = match.index ?? 0;
    const context = statement.slice(Math.max(0, index - 120), Math.min(statement.length, index + match[0].length + 40));
    if (!ANSWER_FORMAT_KEYWORDS.test(context)) continue;
    const prefix = match[1]!;
    return { prefix, pattern: new RegExp(`^${escapeRegExp(prefix)}\\{[^{}\\s]{1,512}\\}$`) };
  }
  return null;
}

/** 提交前格式預檢：不符時回傳 host 的拒絕值（不改寫候選）；無格式或相符回傳 undefined。 */
export function answerFormatRefusal(bytes: Buffer, format: AnswerFormat | null): { refused: 'answer_format'; expected: string; actualPrefix: string } | undefined {
  if (!format || format.pattern.test(bytes.toString('utf8'))) return undefined;
  const actualPrefix = bytes.subarray(0, 16).toString('utf8').replace(/[^\x20-\x7e]/g, '.');
  return { refused: 'answer_format', expected: `${format.prefix}{...}`, actualPrefix };
}

/** The pinned facts of one challenge, no host paths except `materialsDir`. */
export interface PreparedChallenge {
  id: string; title: string | null; target: Challenge['target'] | null; reachability: Reachability | null;
  extraTargets?: Challenge['extraTargets'];
  extraReachability?: Reachability[];
  materials: Array<{ name: string; sha256: string; bytes: number }>;
  /** 題面明寫的答案格式；host 只在提交前預檢，不送給模型。 */
  answerFormat: AnswerFormat | null;
  /** Host-side only; never returned to a model. */
  materialsDir: string;
}

export interface PrepareRunInput {
  challenge: Challenge;
  challengeListPath: string;
  reachabilityTimeoutMs: number;
  workspace: string;
  evidence: string;
  secrets: readonly string[];
  signal?: AbortSignal;
}

/** 固定一題的材料並檢查可達性；呼叫前須先通過 `validateChallengeFiles`。 */
export async function prepareRun(input: PrepareRunInput): Promise<PreparedChallenge> {
  const { challenge, signal } = input, timeoutMs = input.reachabilityTimeoutMs;
  signal?.throwIfAborted();
  const pinned = await collect(challenge, input.secrets);

  let reachability: Reachability | null = null, extraReachability: Reachability[] = [];
  if (challenge.target) {
    reachability = await checkReachable(challenge.target.host, challenge.target.port, timeoutMs, signal);
    if (challenge.extraTargets?.length) {
      extraReachability = await Promise.all(challenge.extraTargets.map(extra => checkReachable(extra.host, extra.port, timeoutMs, signal)));
    }
  }
  signal?.throwIfAborted();
  const record = {
    id: challenge.id, ...(challenge.title ? { title: challenge.title } : {}),
    target: challenge.target ?? null, reachability,
    ...(challenge.extraTargets?.length ? { extraTargets: challenge.extraTargets, extraReachability } : {}),
    materials: pinned.map(({ name, source, sha256, bytes }) => ({ name, source: source ?? 'inline statement', sha256, bytes }))
  };
  const evidence = (rejected: boolean) => writeFile(join(input.evidence, 'challenges.json'),
    JSON.stringify(createRedactor(input.secrets).value({ rejected, challengeList: input.challengeListPath, challenges: [record] }).value, null, 2), { flag: 'wx', mode: 0o600 });
  const unreachable = reachability?.reachable === false ? reachability : extraReachability.find(r => !r.reachable);
  if (unreachable) {
    await evidence(true);
    throw new Blocked(`challenge target unreachable: ${challenge.id} (${unreachable.error ?? 'unreachable'})`);
  }

  const materialsDir = join(input.workspace, challenge.id, 'materials');
  await mkdir(materialsDir, { recursive: true, mode: 0o700 });
  for (const file of pinned) {
    const destination = join(materialsDir, file.name);
    await writeFile(destination, file.content, { flag: 'wx' });
    await chmod(destination, 0o444);
  }
  await evidence(false);
  const statement = pinned.find(file => file.name === 'statement.md')?.content.toString('utf8') ?? '';
  return {
    id: challenge.id, title: challenge.title ?? null, target: challenge.target ?? null, reachability,
    ...(challenge.extraTargets?.length ? { extraTargets: challenge.extraTargets, extraReachability } : {}),
    materials: pinned.map(({ name, sha256, bytes }) => ({ name, sha256, bytes })), answerFormat: extractAnswerFormat(statement), materialsDir
  };
}
