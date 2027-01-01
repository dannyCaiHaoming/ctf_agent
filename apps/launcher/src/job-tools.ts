// Managed jobs, executed host-side or in a per-session tool container. argv runs directly with no shell, each job in its own process
// group, with a whitelisted environment and /dev/null on stdin. Every handle is checked against the caller's binding.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { HostEnvironment } from './host-env.js';

/** Bytes per `job.read` page; well below the tool result limit in agent.ts. */
export const JOB_PAGE_BYTES = 32768;
/** Stored bytes per output stream; anything past this is dropped and the stream is marked truncated. */
export const JOB_OUTPUT_LIMIT = 1048576;
/** Grace between SIGTERM and SIGKILL for a job's process group. */
export const JOB_KILL_GRACE_MS = 2000;
export const SESSION_JOB_LIMIT = 2;
export const CHALLENGE_JOB_LIMIT = 8;
/** 分支會話合計最多占用的每題在途 job；其餘兩個由 lead 與 verifier 共用。分支占滿時，lead 占 1 個 verifier 只剩 1 個，占 2 個 verifier 會被拒。 */
export const BRANCH_JOB_LIMIT = CHALLENGE_JOB_LIMIT - 2;

const ARGV_MAX_ITEMS = 32;
const ARG_MAX_BYTES = 4096;
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 600000;
const DEFAULT_WAIT_MS = 5000;
export const MAX_WAIT_MS = 30000;
/** Maximum JSON-encoded excerpt data per stream (excluding its surrounding quotes and metadata). */
const EXCERPT_DATA_BYTES = 2048;
/** maximum JSON-encoded tail data per stream of a timed-out or cancelled job (binary: 768 raw bytes, 1024 base64 characters). */
export const TAIL_EXCERPT_DATA_BYTES = 1024;
/** 多 probe 摘要裡每個 probe、每條串流的預覽上限（同樣以 JSON 編碼後的資料長度計）。 */
export const PROBE_EXCERPT_BYTES = 512;

export type JobState = 'running' | 'exited' | 'timed_out' | 'cancelled' | 'failed_to_start';

/** 一個批次 probe：同一 job 內序列或並行執行的具名 argv。 */
export interface JobProbeSpec { name: string; argv: string[] }
export interface ProbeExcerpt {
  encoding: 'utf8' | 'base64';
  data: string;
  /** true 表示該 probe 的此串流總長超過本段預覽（與 job 層 excerpts.*.previewOmitted 同口徑）。 */
  previewOmitted: boolean;
}
/** 每個已執行 probe 的宿主摘要；完整輸出仍在 job 的 stdout／stderr 串流。 */
export interface JobProbeResult {
  name: string; exitCode: number | null; timedOut: boolean;
  stdoutBytes: number; stderrBytes: number; stdoutSha256: string; stderrSha256: string;
  /** 在 job stdout／stderr 串流中的起始 offset；多 probe 時用來精確選取單一 probe 的輸出。 */
  stdoutOffset?: number; stderrOffset?: number;
  /** 只在多 probe 且該串流非空時附上；單一 probe 由 job 層 excerpts 涵蓋。 */
  stdoutExcerpt?: ProbeExcerpt; stderrExcerpt?: ProbeExcerpt;
  failedToStart?: true;
}
/** 單一 job 內 probes 的並行上限；避免放大容器 CPU／pids 壓力。 */
export const PROBE_PARALLEL_LIMIT = 4;
/** docker 容器名的截斷長度。 */
const CONTAINER_NAME_MAX = 120;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** 半開區間 [start, end) 的同時在途峰值；同一時間點先算結束，量測並發度時不虛增。 */
export function peakOverlap(intervals: ReadonlyArray<{ start: number; end: number }>): number {
  const edges = intervals.flatMap(({ start, end }) => [[start, 1], [end, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let active = 0, peak = 0;
  for (const [, delta] of edges) peak = Math.max(peak, active += delta);
  return peak;
}

/** The caller's binding. A handle is valid only for the same session and challenge. */
export interface JobBinding {
  sessionId: string;
  challengeId: string;
  workDir: string;
  materialsDir: string;
  publishedDir: string;
  /** Host-owned callback body directory; mounted read-only in containers and exposed as $CTF_CALLBACKS when present. */
  callbacksDir?: string;
  /** 分支的在途 job 另受 `BRANCH_JOB_LIMIT`；省略視為 lead。 */
  role?: 'solver' | 'branch' | 'verifier';
}

type JobOwner = Pick<JobBinding, 'sessionId' | 'challengeId'>;

/** probes job 的實測事實；`maxConcurrent` 來自子行程 spawn→exit 區間，不是 worker 數。 */
export interface ProbeRunStats {
  job: string; probes: number;
  /** 實際取得 pid 且不是啟動失敗（容器內缺指令也算啟動失敗）的 probe 數。 */
  started: number; failedToStart: number;
  concurrencyCap: number; maxConcurrent: number; state: JobState;
}

/** 工具呼叫帶進來的執行脈絡。`beforeStart` 在全部前檢與容量檢查通過後、建立任何檔案或行程之前同步呼叫；拋錯就不啟動。 */
export interface JobOperation {
  signal: AbortSignal; deadline: number; onRegistered: (id: string) => void; beforeStart?: () => void;
  /** probes job 即將落定時呼叫一次（同步、非同步、逾時與取消都涵蓋）。 */
  onProbesSettled?: (stats: ProbeRunStats) => void;
}

/** Thrown for any refusal; the tool layer turns `code` into a fixed denial message. */
export class JobRefused extends Error { constructor(readonly code: string) { super(code); } }

interface Stream {
  path: string;
  fd: number;
  bytes: number;
  // Count the bytes accepted by the file write separately from the in-memory capture.
  storedBytes: number;
  droppedBytes: number;
  inputComplete: boolean;
  truncated: boolean;
  chunks: Buffer[];
}
interface Deferred { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void }

/**
 * Optional per-session tool container (tool image design, section 4). When `container` yields a container for a
 * binding, the job runs there through `docker exec`; a small shell prologue starts it in a new session, so its process
 * group id is recorded inside the container and signals reach only that group. Paths are mounted at the same absolute
 * paths.
 */
export interface JobContainers {
  container(binding: JobBinding): Promise<string | undefined>;
  /** The image's fixed PATH; the host PATH is never passed into the container. */
  path: string;
  docker?: string;
  /** 宿主環境 adapter；提供平台參數、容器路徑對應與行程終止方式。 */
  readonly hostEnv?: HostEnvironment;
  /** Whitelisted extra container-only environment variables (e.g. CTF_DEPS). */
  extraEnv?: Readonly<Record<string, string>>;
  /** 移除單一會話的容器；無法確認移除時必須拋錯。 */
  remove?(sessionId: string): Promise<void>;
}

/** The tool image's fixed PATH (docker/tool-image/Dockerfile). */
export const TOOL_IMAGE_PATH = '/opt/ctf-venv/bin:/usr/local/bin:/usr/bin:/bin';
/** Machine-generated tool inventory inside the tool image. */
export const TOOL_INVENTORY_PATH = '/opt/ctf-tools/inventory.json';
/** Read-only root for prefetched dependencies and allowlisted official runtimes inside tool containers. */
export const DEPS_MOUNT = '/opt/ctf-deps';
const CONTAINER_ENV_WHITELIST = new Set(['CTF_DEPS']);

/**
 * Hard per-container resource caps (docker run --memory/--memory-swap, --cpus, --pids-limit). Generous enough for normal
 * builds and scripts, while an out-of-memory process or fork loop stays inside its container instead of the host.
 */
export interface ContainerLimits { memory: string; cpus: string; pidsLimit: number }
export const DEFAULT_CONTAINER_LIMITS: Readonly<ContainerLimits> = Object.freeze({ memory: '2g', cpus: '2', pidsLimit: 256 });

/** Validates limits and returns the docker run arguments; swap is pinned to the memory cap so memory cannot spill into swap. */
export function containerLimitArgs(overrides: Partial<ContainerLimits> = {}): string[] {
  const limits = { ...DEFAULT_CONTAINER_LIMITS, ...overrides };
  if (!/^[1-9]\d{0,5}[kmg]$/i.test(limits.memory)) throw new Error('invalid tool container memory limit');
  if (!/^(?:\d{1,3})(?:\.\d{1,2})?$/.test(limits.cpus) || Number(limits.cpus) <= 0) throw new Error('invalid tool container cpu limit');
  if (!Number.isInteger(limits.pidsLimit) || limits.pidsLimit < 16 || limits.pidsLimit > 65536) throw new Error('invalid tool container pids limit');
  // A sane RLIMIT_NOFILE: hosts whose Docker daemon inherits an "unlimited" nofile make glibc/JVM processes abort with
  // "unable to allocate file descriptor table - out of memory" before they can even start.
  return ['--memory', limits.memory, '--memory-swap', limits.memory, '--cpus', limits.cpus, '--pids-limit', String(limits.pidsLimit), '--ulimit', 'nofile=65536:65536'];
}

/**
 * 一個 run 實例的容器名稱前綴。附 host 產生的實例 UUID：同行程的兩個 run 即使在不同資料根用了相同 run id，
 * 也不會撞名，回收只會動到自己建立的容器。
 */
export const containerPrefix = (runId: string): string => `ctf-${runId}-${randomUUID()}`;

/**
 * One container per solving session, created at its first job and reused until `removeAll` at the end of the run.
 * `--init` reaps orphans, so a cancelled group leaves no zombie members; materials and published are read-only.
 * Network defaults to none: job network scope is still open.
 */
export class ToolContainers implements JobContainers {
  readonly path: string;
  readonly docker: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly hostEnv?: HostEnvironment;
  private readonly started = new Map<string, Promise<string>>();
  private readonly limitArgs: string[];
  constructor(private readonly options: { image: string; prefix: string; network?: string; user?: string; path?: string; docker?: string; hostEnv?: HostEnvironment;
    /** Extra read-only mounts shared by every session container, e.g. prefetched crates/deps. */
    mounts?: ReadonlyArray<{ source: string; target: string }>;
    /** Extra environment variables passed only in container mode after whitelist filtering. */
    extraEnv?: Readonly<Record<string, string>>;
    /** Overrides for DEFAULT_CONTAINER_LIMITS; the caps themselves are always applied. */
    limits?: Partial<ContainerLimits> }) {
    this.path = options.path ?? TOOL_IMAGE_PATH;
    this.hostEnv = options.hostEnv;
    this.docker = options.docker ?? options.hostEnv?.docker ?? 'docker';
    this.extraEnv = options.extraEnv;
    this.limitArgs = containerLimitArgs(options.limits);
  }

  container(binding: JobBinding): Promise<string> {
    let started = this.started.get(binding.sessionId);
    if (!started) {
      started = this.start(binding);
      this.started.set(binding.sessionId, started);
      started.catch(() => this.started.delete(binding.sessionId));
    }
    return started;
  }

  /**
   * Removes every started container. A container counts as removed only when `docker rm` succeeds or Docker reports it
   * missing; any other container stays recorded (so a later call retries it) and the call rejects with the counts.
   */
  async removeAll(): Promise<void> {
    const entries = [...this.started.entries()];
    const settled = await Promise.allSettled(entries.map(([, started]) => started));
    const owned = entries.flatMap(([session], i) => settled[i]!.status === 'fulfilled' ? [[session, (settled[i] as PromiseFulfilledResult<string>).value] as const] : []);
    for (const [session] of entries) this.started.delete(session);
    if (!owned.length) return;
    const failed = await this.destroy(owned);
    for (const { session, name } of failed) this.started.set(session, Promise.resolve(name));
    if (failed.length) throw notRemoved(failed);
  }

  /** 移除一個會話的容器（分支結束即回收）。確認移除才解除記錄，否則留給 removeAll 重試並回報。 */
  async remove(sessionId: string): Promise<void> {
    const started = this.started.get(sessionId);
    if (!started) return;
    let name: string;
    // 啟動失敗的記錄由 container() 自行清掉。
    try { name = await started; } catch { return; }
    const failed = await this.destroy([[sessionId, name]]);
    if (failed.length) throw notRemoved(failed);
    if (this.started.get(sessionId) === started) this.started.delete(sessionId);
  }

  /** `docker rm -f` 後逐一確認；回傳仍存在（present）或查不到狀態的項目。 */
  private async destroy(owned: ReadonlyArray<readonly [string, string]>): Promise<{ session: string; name: string; present: boolean }[]> {
    const docker = (args: string[]) => new Promise<{ ok: boolean; stderr: string }>(resolve =>
      execFile(this.docker, args, (error, _stdout, stderr) => resolve({ ok: !error, stderr: String(stderr ?? '') })));
    if ((await docker(['rm', '-f', ...owned.map(([, name]) => name)])).ok) return [];
    const failed: { session: string; name: string; present: boolean }[] = [];
    for (const [session, name] of owned) {
      const probe = await docker(['container', 'inspect', '--format', '{{.Id}}', name]);
      if (!probe.ok && /no such (container|object)/i.test(probe.stderr)) continue;
      failed.push({ session, name, present: probe.ok });
    }
    return failed;
  }

  private containerName(sessionId: string): string {
    const raw = `${this.options.prefix}-${sessionId}`, name = raw.replace(/[^a-zA-Z0-9_.-]/g, '-');
    if (name.length <= CONTAINER_NAME_MAX) return name;
    // 只有超長才截斷；附完整名稱的短雜湊，讓只差尾端的兄弟會話（例如同批分支）不撞名。
    return `${name.slice(0, CONTAINER_NAME_MAX - 9)}-${sha256(Buffer.from(raw)).slice(0, 8)}`;
  }

  private start(b: JobBinding): Promise<string> {
    const name = this.containerName(b.sessionId), env = this.hostEnv;
    const user = this.options.user ?? env?.containerUser ?? `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
    const mount = (source: string, target: string, readOnly = false) => env ? env.mountArgs(source, target, readOnly) : ['-v', `${source}:${target}${readOnly ? ':ro' : ''}`];
    const workDir = env?.containerPath(b.workDir) ?? b.workDir;
    const materialsDir = env?.containerPath(b.materialsDir) ?? b.materialsDir;
    const publishedDir = env?.containerPath(b.publishedDir) ?? b.publishedDir;
    const callbacksDir = b.callbacksDir ? env?.containerPath(b.callbacksDir) ?? b.callbacksDir : undefined;
    const args = ['run', '-d', ...(env?.containerPlatformArgs() ?? []), '--init', '--name', name, '--network', this.options.network ?? 'none',
      ...(user ? ['--user', user] : []), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', ...this.limitArgs,
      ...mount(b.workDir, workDir), ...mount(b.materialsDir, materialsDir, true), ...mount(b.publishedDir, publishedDir, true),
      ...(b.callbacksDir && callbacksDir ? mount(b.callbacksDir, callbacksDir, true) : []),
      ...(this.options.mounts ?? []).flatMap(m => mount(m.source, m.target, true)), this.options.image, 'sleep', 'infinity'];
    return new Promise((resolve, reject) => execFile(this.docker, args, error => error ? reject(new JobRefused('tool container')) : resolve(name)));
  }
}

function notRemoved(failed: ReadonlyArray<{ present: boolean }>): Error {
  const left = failed.filter(entry => entry.present).length;
  return new Error(`tool containers not removed: ${left} still present, ${failed.length - left} unknown`);
}

// $0 is the job id; "$@" is argv. A missing program leaves a marker so the host reports failed_to_start, not the
// program's own exit 127. setsid makes the inner shell a group leader, so $$ is the group id to signal.
const CONTAINER_PROLOGUE = 'mkdir -p /tmp/ctf-jobs && { command -v -- "$1" >/dev/null 2>&1 || { : > "/tmp/ctf-jobs/$0.missing"; exit 127; }; } && ' +
  'exec /usr/bin/setsid -w /bin/sh -c \'echo $$ > "/tmp/ctf-jobs/$0" && exec "$@"\' "$0" "$@"';

interface Job {
  id: string;
  sessionId: string;
  challengeId: string;
  /** 由分支會話啟動：占用分支的每題名額。 */
  branch: boolean;
  state: JobState;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Stream;
  stderr: Stream;
  child?: ChildProcess;
  timer?: NodeJS.Timeout;
  reaping?: Promise<void>;
  reapIncomplete: boolean;
  settled: boolean;
  exited: Deferred;
  closed: Deferred;
  done: Deferred;
  abort?: () => void;
  signalOwner?: AbortSignal;
  container?: string;
  /** 只有 probes job 有：已開始 probe 的摘要、各串流是否每個 probe 都讀到 EOF、中止所有在途 probe 的入口，以及落定前的一次性統計回報。 */
  probes?: { results: JobProbeResult[]; streamsComplete: { stdout: boolean; stderr: boolean }; kill?: (state: 'timed_out' | 'cancelled') => void; report?: () => void };
}

export class JobManager {
  private readonly jobs = new Map<string, Job>();
  private readonly pathEnv: string;

  constructor(private readonly options: { jobsRoot: string; pathEnv?: string; containers?: JobContainers; hostEnv?: HostEnvironment }) {
    this.pathEnv = options.pathEnv ?? process.env.PATH ?? '/usr/bin:/bin';
  }

  /** Starts a job; returns its handle, and its exit code if it ends within `wait_ms`. */
  async run(binding: JobBinding, args: Record<string, unknown>, operation?: JobOperation) {
    if (args.probes !== undefined) {
      // `parallel` 開關已移除：多 probe 一律並行，殘留的鍵直接拒絕，不靜默忽略。
      if (args.argv !== undefined || args.parallel !== undefined) throw new JobRefused('probes');
      return this.runProbes(binding, checkProbes(args.probes), args, operation);
    }
    operation?.signal.throwIfAborted();
    const argv = checkArgv(args.argv);
    const timeoutMs = boundedInt(args.timeout_ms, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS, 'timeout');
    const waitMs = boundedInt(args.wait_ms, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS, 'wait');
    if (!isDirectory(binding.workDir)) throw new JobRefused('workdir');
    // Await the container before the capacity check, so the check and the registration below stay synchronous.
    const container = await this.options.containers?.container(binding);
    if (!container && this.options.hostEnv && !this.options.hostEnv.supportsHostJobs) throw new JobRefused('host jobs');
    operation?.signal.throwIfAborted();
    this.assertCapacity(binding);
    operation?.beforeStart?.();

    const id = randomUUID();
    const dir = join(this.options.jobsRoot, binding.sessionId, id);
    mkdirSync(dir, { recursive: true });
    const stdout = openStream(join(dir, 'stdout.bin'));
    let stderr: Stream;
    try { stderr = openStream(join(dir, 'stderr.bin')); } catch (error) { closeStream(stdout); throw error; }
    let child: ChildProcess;
    try { child = container
      ? spawn(this.docker, ['exec', '-w', this.containerPath(binding.workDir), container, '/usr/bin/env', '-i',
          ...Object.entries(this.childEnv(binding, this.options.containers!)).map(([k, v]) => `${k}=${v}`),
          '/bin/sh', '-c', CONTAINER_PROLOGUE, id, ...argv], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
      : spawn(argv[0]!, argv.slice(1), {
      cwd: binding.workDir,
      env: this.childEnv(binding),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true
    }); } catch (error) { closeStream(stdout); closeStream(stderr); throw error; }
    const job: Job = {
      id, sessionId: binding.sessionId, challengeId: binding.challengeId, branch: binding.role === 'branch', state: 'running',
      exitCode: null, signal: null, child, reapIncomplete: false, settled: false, container,
      stdout, stderr,
      exited: deferred(), closed: deferred(), done: deferred()
    };
    this.jobs.set(id, job);
    operation?.onRegistered(id);
    if (operation) {
      job.signalOwner = operation.signal; job.abort = () => this.stop(job, operation.signal.reason === 'deadline' ? 'timed_out' : 'cancelled');
      operation.signal.addEventListener('abort', job.abort, { once: true });
    }

    child.stdout!.on('data', (chunk: Buffer) => writeStream(job.stdout, chunk));
    child.stderr!.on('data', (chunk: Buffer) => writeStream(job.stderr, chunk));
    child.once('close', () => job.closed.resolve());
    child.once('error', () => {
      // No pid means the spawn itself failed (for example a missing program); there is no process group to end.
      if (child.pid !== undefined) return;
      job.state = 'failed_to_start';
      job.exited.resolve();
      void this.finish(job);
    });
    child.once('exit', (code, signal) => this.exit(job, code, signal));
    job.timer = setTimeout(() => this.stop(job, 'timed_out'), Math.min(timeoutMs, operation ? Math.max(0, operation.deadline - Date.now()) : timeoutMs));
    if (operation?.signal.aborted) this.stop(job, 'cancelled');

    await Promise.race([job.exited.promise, delay(waitMs)]);
    return job.state === 'running' ? snapshot(job) : terminalSnapshot(job);
  }

  /**
   * 批次 probes：同一個 job id 與串流內執行 1–16 個具名 argv，最多 `PROBE_PARALLEL_LIMIT` 路並行。
   * 每個 probe 各自捕獲 stdout／stderr（各最多 JOB_OUTPUT_LIMIT）與獨立 timeout，完成後依輸入順序
   * 寫入 job 串流並附 host 分隔標記；deadline／取消中止所有在途 probe，未開始的不列入摘要。
   * 自然結束、逾時與中止都走同一個冪等收尾：回收行程群組（容器內另查缺指令並清 pid 檔）、確認管線是否讀到 EOF，才寫摘要。
   */
  private async runProbes(binding: JobBinding, probes: JobProbeSpec[], args: Record<string, unknown>, operation?: JobOperation) {
    const limit = Math.min(PROBE_PARALLEL_LIMIT, probes.length);
    operation?.signal.throwIfAborted();
    const timeoutMs = boundedInt(args.timeout_ms, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS, 'timeout');
    const waitMs = boundedInt(args.wait_ms, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS, 'wait');
    if (!isDirectory(binding.workDir)) throw new JobRefused('workdir');
    const container = await this.options.containers?.container(binding);
    if (!container && this.options.hostEnv && !this.options.hostEnv.supportsHostJobs) throw new JobRefused('host jobs');
    operation?.signal.throwIfAborted();
    this.assertCapacity(binding);
    operation?.beforeStart?.();
    const id = randomUUID();
    const dir = join(this.options.jobsRoot, binding.sessionId, id);
    mkdirSync(dir, { recursive: true });
    const stdout = openStream(join(dir, 'stdout.bin'));
    let stderr: Stream;
    try { stderr = openStream(join(dir, 'stderr.bin')); } catch (error) { closeStream(stdout); throw error; }
    const job: Job = {
      id, sessionId: binding.sessionId, challengeId: binding.challengeId, branch: binding.role === 'branch', state: 'running',
      exitCode: null, signal: null, reapIncomplete: false, settled: false, container,
      stdout, stderr, probes: { results: [], streamsComplete: { stdout: true, stderr: true } },
      exited: deferred(), closed: deferred(), done: deferred()
    };
    this.jobs.set(id, job);
    operation?.onRegistered(id);

    type Capture = { chunks: Buffer[]; bytes: number; truncated: boolean };
    type Active = {
      index: number; spec: JobProbeSpec; key: string; child?: ChildProcess; out: Capture; err: Capture;
      exitCode: number | null; signal: NodeJS.Signals | null; failedToStart: boolean; timedOut: boolean; settled: boolean;
      /** exit 當下定案：自然結束的 probe 在收尾期間才遇到 deadline／取消，不算逾時。 */
      exitedNaturally: boolean; stdoutComplete: boolean; stderrComplete: boolean;
      closed: Deferred; settling?: Promise<void>;
      timer?: NodeJS.Timeout; done: Deferred; kill: () => Promise<void>;
      /** 單調時鐘：取得 pid 的時間與行程結束時間（收尾時仍無 exit 就取收尾開始時間，不含回收期）。 */
      spawnedAt?: number; exitedAt?: number;
    };
    const emptyCapture = (): Capture => ({ chunks: [], bytes: 0, truncated: false });
    const collect = (cap: Capture, chunk: Buffer) => {
      const room = JOB_OUTPUT_LIMIT - cap.bytes;
      if (chunk.length > room) cap.truncated = true;
      const part = chunk.subarray(0, Math.min(room, chunk.length));
      if (part.length > 0) { cap.chunks.push(Buffer.from(part)); cap.bytes += part.length; }
    };
    const excerptOf = (cap: Capture): ProbeExcerpt => {
      const prefix = Buffer.concat(cap.chunks, Math.min(cap.bytes, PROBE_EXCERPT_BYTES));
      const { encoding, data, length } = encodeBoundedExcerpt(prefix, cap.bytes, PROBE_EXCERPT_BYTES);
      return { encoding, data, previewOmitted: length < cap.bytes || cap.truncated };
    };
    const results: (JobProbeResult | null)[] = probes.map(() => null);
    const signals: (NodeJS.Signals | null)[] = probes.map(() => null);
    const pending = new Map<number, { out: Capture; err: Capture }>();
    const active = new Set<Active>();
    const launched: Active[] = [];
    const killPromises: Promise<void>[] = [];
    let emitted = 0, next = 0, anyFailed = false, anyTimedOut = false;
    const stateOf = (): JobState => job.state;
    const requestStop = (state: 'timed_out' | 'cancelled') => {
      if (stateOf() !== 'running') return;
      job.state = state;
      for (const run of active) killPromises.push(settleProbe(run));
    };
    job.probes!.kill = requestStop;
    const onAbort = () => requestStop(operation?.signal.reason === 'deadline' ? 'timed_out' : 'cancelled');
    operation?.signal.addEventListener('abort', onAbort, { once: true });

    const childFor =(probe: JobProbeSpec, key: string) => container
      ? spawn(this.docker, ['exec', '-w', this.containerPath(binding.workDir), container, '/usr/bin/env', '-i',
          ...Object.entries(this.childEnv(binding, this.options.containers!)).map(([k, v]) => `${k}=${v}`),
          '/bin/sh', '-c', CONTAINER_PROLOGUE, key, ...probe.argv], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
      : spawn(probe.argv[0]!, probe.argv.slice(1), { cwd: binding.workDir, env: this.childEnv(binding), stdio: ['ignore', 'pipe', 'pipe'], detached: true });

    const flush = () => {
      while (emitted < probes.length) {
        const result = results[emitted];
        if (!result) break;
        const cap = pending.get(emitted);
        result.stdoutOffset = job.stdout.bytes;
        result.stderrOffset = job.stderr.bytes;
        if (cap) {
          for (const chunk of cap.out.chunks) writeStream(job.stdout, chunk);
          for (const chunk of cap.err.chunks) writeStream(job.stderr, chunk);
          // 超過單一 probe 捕獲上限而丟掉的部分不會進 job 串流，截斷旗標要一起帶上。
          if (cap.out.truncated) job.stdout.truncated = true;
          if (cap.err.truncated) job.stderr.truncated = true;
          pending.delete(emitted);
        }
        // 單一 probe 的 job 串流就是原始 stdout／stderr，不寫分隔標記，讓 source="job" 發布不會混入 host 文字。
        if (probes.length > 1) {
          const exitLabel = result.failedToStart ? 'failed_to_start' : result.exitCode !== null ? String(result.exitCode) : result.timedOut ? 'timed_out' : stateOf() === 'cancelled' ? 'cancelled' : 'null';
          const marker = Buffer.from(`\n=== probe ${result.name} exit=${exitLabel} ===\n`);
          writeStream(job.stdout, marker);
          writeStream(job.stderr, marker);
        }
        emitted++;
      }
    };
    const complete = (run: Active, failedToStart: boolean) => {
      if (run.settled) return;
      run.settled = true;
      if (run.timer) clearTimeout(run.timer);
      active.delete(run);
      const timedOut = !run.exitedNaturally && (run.timedOut || stateOf() === 'timed_out');
      if (timedOut) anyTimedOut = true;
      if (failedToStart) anyFailed = true;
      if (!run.stdoutComplete) job.probes!.streamsComplete.stdout = false;
      if (!run.stderrComplete) job.probes!.streamsComplete.stderr = false;
      // 合併串流的前段看不到後面的 probe，所以多 probe 時逐個附短預覽。
      const preview = probes.length > 1;
      const result: JobProbeResult = {
        name: run.spec.name, exitCode: failedToStart ? null : run.exitCode, timedOut,
        stdoutBytes: run.out.bytes, stderrBytes: run.err.bytes,
        stdoutSha256: sha256(Buffer.concat(run.out.chunks)), stderrSha256: sha256(Buffer.concat(run.err.chunks)),
        ...(preview && run.out.bytes > 0 ? { stdoutExcerpt: excerptOf(run.out) } : {}),
        ...(preview && run.err.bytes > 0 ? { stderrExcerpt: excerptOf(run.err) } : {}),
        ...(failedToStart ? { failedToStart: true as const } : {})
      };
      results[run.index] = result;
      signals[run.index] = failedToStart ? null : run.signal;
      pending.set(run.index, { out: run.out, err: run.err });
      job.probes!.results = results.filter((r): r is JobProbeResult => r !== null);
      flush();
      run.done.resolve();
    };
    // done 必定落定：非預期錯誤經 launch() 交給 pool.catch，不懸掛，也不成為未處理的 rejection。
    const settleProbe = (run: Active): Promise<void> => run.settling ??= (async () => {
      const child = run.child!, settleStartedAt = performance.now();
      try {
        if (run.timer) clearTimeout(run.timer);
        // 沒有 pid 就是啟動失敗（例如主機模式缺指令），沒有行程群組要收尾。
        if (child.pid === undefined) run.failedToStart = true;
        else {
          if (container) {
            const reaped = await this.reapContainerProbe(child, container, run.key, run.exitedNaturally && run.exitCode === 127);
            if (reaped.incomplete) job.reapIncomplete = true;
            if (reaped.missing) { run.failedToStart = true; run.exitCode = null; run.signal = null; }
          } else if (groupAlive(child.pid) && await this.killHostProbe(child)) job.reapIncomplete = true;
          await Promise.race([run.closed.promise, delay(500)]);
        }
        run.stdoutComplete = run.failedToStart || (child.stdout?.readableEnded ?? true);
        run.stderrComplete = run.failedToStart || (child.stderr?.readableEnded ?? true);
        run.exitedAt ??= settleStartedAt;
        complete(run, run.failedToStart);
      } catch (error) {
        run.done.reject(error);
      } finally {
        // 未讀到 EOF（例如脫離行程組的子行程仍持有管線）就銷毀父端讀取管線以釋放 fd。
        if (!child.stdout?.readableEnded) child.stdout?.destroy();
        if (!child.stderr?.readableEnded) child.stderr?.destroy();
      }
    })();
    const launch = (index: number, probe: JobProbeSpec): Promise<void> => {
      const run: Active = {
        index, spec: probe, key: `${id}-p${index}`, out: emptyCapture(), err: emptyCapture(),
        exitCode: null, signal: null, failedToStart: false, timedOut: false, settled: false, done: deferred(),
        exitedNaturally: false, stdoutComplete: false, stderrComplete: false, closed: deferred(),
        kill: async () => {}
      };
      run.kill = async () => {
        if (run.settled || run.child?.pid === undefined) return;
        const incomplete = container ? (await this.reapContainerProbe(run.child, container, run.key, false)).incomplete : await this.killHostProbe(run.child);
        if (incomplete) job.reapIncomplete = true;
      };
      launched.push(run);
      let child: ChildProcess;
      try { child = childFor(probe, run.key); } catch {
        run.failedToStart = run.stdoutComplete = run.stderrComplete = true;
        complete(run, true);
        return run.done.promise;
      }
      run.child = child;
      if (child.pid !== undefined) run.spawnedAt = performance.now();
      active.add(run);
      child.stdout!.on('data', (chunk: Buffer) => collect(run.out, chunk));
      child.stderr!.on('data', (chunk: Buffer) => collect(run.err, chunk));
      child.once('exit', (code, signal) => {
        run.exitedAt ??= performance.now();
        run.exitCode = code; run.signal = signal;
        run.exitedNaturally = !run.timedOut && stateOf() === 'running';
        void settleProbe(run);
      });
      child.once('error', () => { if (child.pid === undefined) void settleProbe(run); });
      child.once('close', () => run.closed.resolve());
      run.timer = setTimeout(() => {
        if (run.settling) return;
        run.timedOut = true;
        killPromises.push(settleProbe(run));
      }, timeoutMs);
      return run.done.promise;
    };
    const worker = async () => {
      while (stateOf() === 'running') {
        const index = next++;
        if (index >= probes.length) return;
        // 尚未啟動的 probe 在截止後不再開始，即使截止計時器還沒輪到。
        if (operation && Date.now() >= operation.deadline) { requestStop('timed_out'); return; }
        await launch(index, probes[index]!);
      }
    };
    job.probes!.report = () => {
      if (!operation?.onProbesSettled) return;
      const started = launched.filter(run => run.spawnedAt !== undefined && !run.failedToStart);
      operation.onProbesSettled({
        job: id, probes: probes.length, started: started.length, failedToStart: launched.filter(run => run.failedToStart).length, concurrencyCap: limit,
        maxConcurrent: peakOverlap(started.map(run => ({ start: run.spawnedAt!, end: run.exitedAt ?? performance.now() }))), state: job.state
      });
    };
    // 註冊前就已中止時不啟動任何 probe；放在收尾函式宣告之後。
    if (operation?.signal.aborted) onAbort();
    // 呼叫端拿到 running 就回傳後，工具層的計時器與訊號轉發已清掉，run 截止只能由 job 自己收尾；逐 probe 時限照舊。
    else if (operation && Number.isFinite(operation.deadline)) {
      const remaining = operation.deadline - Date.now();
      if (remaining <= 0) requestStop('timed_out');
      else job.timer = setTimeout(() => requestStop('timed_out'), Math.min(2 ** 31 - 1, remaining));
    }
    const pool = (async () => {
      await Promise.all(Array.from({ length: limit }, () => worker()));
      await Promise.all(killPromises);
      operation?.signal.removeEventListener('abort', onAbort);
      flush();
      // 依輸入順序取最後一個實際啟動的 probe，退出碼與訊號成對寫入；並行時的完成先後不影響結果。
      const last = results.findLastIndex(result => result !== null && !result.failedToStart);
      if (last >= 0) { job.exitCode = results[last]!.exitCode; job.signal = signals[last] ?? null; }
      if (stateOf() === 'running') job.state = anyTimedOut ? 'timed_out' : anyFailed ? 'failed_to_start' : 'exited';
      job.closed.resolve(); job.exited.resolve();
      await this.finish(job);
    })();
    const handled = pool.catch(async () => {
      if (stateOf() === 'running') job.state = 'failed_to_start';
      // 其他 worker 的 probe 可能仍在途：先終止並等待；之後的輸出無法保證完整。
      await Promise.allSettled([...active].map(run => run.kill()));
      await Promise.all(killPromises);
      operation?.signal.removeEventListener('abort', onAbort);
      job.probes!.streamsComplete = { stdout: false, stderr: false };
      job.closed.resolve(); job.exited.resolve();
      await this.finish(job);
    });
    await Promise.race([handled, delay(waitMs)]);
    return stateOf() === 'running' ? snapshot(job) : terminalSnapshot(job);
  }

  /** One page of stdout or stderr, base64 so that concatenated pages are byte-exact. */
  read(binding: JobBinding, args: Record<string, unknown>) {
    const job = this.own(binding, args.job);
    const stream = args.stream === 'stdout' ? job.stdout : args.stream === 'stderr' ? job.stderr : undefined;
    if (!stream) throw new JobRefused('stream');
    const start = parseCursor(args.cursor, stream.bytes);
    const end = Math.min(start + JOB_PAGE_BYTES, stream.bytes);
    const done = job.settled && end >= stream.bytes;
    return {
      ...snapshot(job),
      stream: args.stream,
      encoding: 'base64' as const,
      data: readRange(stream.path, start, end - start).toString('base64'),
      offset: start,
      truncated: stream.truncated,
      nextCursor: done ? null : String(end),
      done
    };
  }

  /** Fixed host-memory output from the real stream, never an editable work file. */
  outputSnapshot(binding: JobOwner, handle: unknown, which: unknown) {
    const job=this.own(binding,handle);
    if(!job.settled || job.reapIncomplete) throw new JobRefused('job not settled');
    const stream=which==='stdout'?job.stdout:which==='stderr'?job.stderr:undefined;
    if(!stream) throw new JobRefused('stream');
    // 串流未達 EOF（例如脫離行程組的子行程在收尾寬限後仍持有管線）時，即使未達位元組上限也不可標為完整。
    return {bytes:Buffer.concat(stream.chunks),complete:stream.inputComplete && !stream.truncated && job.state==='exited',state:job.state};
  }

  /** Ends the job's process group and returns the final state once the job has settled. */
  async cancel(binding: JobBinding, handle: unknown) {
    const job = this.own(binding, handle);
    this.stop(job, 'cancelled');
    await job.done.promise;
    return snapshot(job);
  }

  async waitSettled(binding: JobBinding, handle: string) { const job = this.own(binding, handle); await job.done.promise; return terminalSnapshot(job); }

  /** 只讀：目前仍在執行的 job id（壓縮後重注用，不改變 job 生命週期）。 */
  running(sessionId?: string): string[] {
    return [...this.jobs.values()].filter(j => (!sessionId || j.sessionId === sessionId) && !j.settled && j.state === 'running').map(j => j.id);
  }

  /** Audit counters for closed streams, independent of the output snapshot or preview. */
  terminalStreams(binding: JobBinding, handle: string) {
    const job = this.own(binding, handle);
    if (!job.settled) return undefined;
    return { stdout: streamMetadata(job.stdout), stderr: streamMetadata(job.stderr) };
  }

  /** 仍無法確認行程已結束的 job 數；容器模式下容器確認移除後，其中的行程必然已結束。 */
  unreaped(containersRemoved: boolean): number {
    return [...this.jobs.values()].filter(job => job.reapIncomplete && !(containersRemoved && job.container)).length;
  }

  async cancelAll(sessionId?: string): Promise<void> {
    const jobs = [...this.jobs.values()].filter(j => (!sessionId || j.sessionId === sessionId) && !j.settled);
    for (const job of jobs) this.stop(job, 'cancelled');
    await Promise.all(jobs.map(j => j.done.promise));
  }

  /**
   * 分支會話結束後的即時回收：先停它的 job、移除它的容器，確認回收後才釋放 job 記錄。
   * 超過 `waitMs` 回 'pending' 讓呼叫端先走，回收在背景繼續；容器仍在記錄裡，run 結尾 removeAll 會再試。
   */
  async cleanupSession(sessionId: string, waitMs?: number): Promise<'done' | 'pending'> {
    const work = (async () => {
      await this.cancelAll(sessionId);
      const containers = this.options.containers;
      await containers?.remove?.(sessionId);
      this.releaseSession(sessionId, containers?.remove !== undefined);
      return 'done' as const;
    })();
    if (waitMs === undefined) return work;
    // 逾時之後才失敗的回收，由 run 結尾的 removeAll 回報。
    work.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([work, new Promise<'pending'>(resolve => { timer = setTimeout(() => resolve('pending'), waitMs); })]); }
    finally { clearTimeout(timer); }
  }

  /** 容器已確認移除時其中的行程必然結束，記錄（含 reapIncomplete）可釋放；否則只有沒有容器且整個會話乾淨落定才釋放，不掩蓋未回收的行程。 */
  private releaseSession(sessionId: string, containerRemoved: boolean): void {
    const own = [...this.jobs.values()].filter(job => job.sessionId === sessionId);
    if (!containerRemoved && (this.options.containers || own.some(job => !job.settled || job.reapIncomplete))) return;
    for (const job of own) if (job.settled) this.jobs.delete(job.id);
  }

  private own(binding: JobOwner, handle: unknown): Job {
    const job = typeof handle === 'string' ? this.jobs.get(handle) : undefined;
    if (!job || job.sessionId !== binding.sessionId || job.challengeId !== binding.challengeId) throw new JobRefused('job handle');
    return job;
  }

  private assertCapacity(binding: JobBinding) {
    const active = [...this.jobs.values()].filter(job => !job.settled || job.reapIncomplete);
    if (active.filter(job => job.sessionId === binding.sessionId).length >= SESSION_JOB_LIMIT) throw new JobRefused('session job limit');
    const challenge = active.filter(job => job.challengeId === binding.challengeId);
    if (binding.role === 'branch' && challenge.filter(job => job.branch).length >= BRANCH_JOB_LIMIT) throw new JobRefused('branch job limit');
    if (challenge.length >= CHALLENGE_JOB_LIMIT) throw new JobRefused('challenge job limit');
  }

  /** Whitelist only: no provider, RPC or platform credential is ever passed to a job. */
  private childEnv(binding: JobBinding, containers?: JobContainers): Record<string, string> {
    const hostEnv = containers?.hostEnv ?? this.options.hostEnv;
    const containerPath = (path: string) => hostEnv?.containerPath(path) ?? path;
    const workDir = containers ? containerPath(binding.workDir) : binding.workDir;
    const materialsDir = containers ? containerPath(binding.materialsDir) : binding.materialsDir;
    const publishedDir = containers ? containerPath(binding.publishedDir) : binding.publishedDir;
    const callbacksDir = binding.callbacksDir ? (containers ? containerPath(binding.callbacksDir) : binding.callbacksDir) : undefined;
    const env: Record<string, string> = {
      PATH: containers?.path ?? this.pathEnv,
      HOME: workDir,
      TMPDIR: workDir,
      LANG: 'C.UTF-8',
      CTF_WORK: workDir,
      CTF_MATERIALS: materialsDir,
      CTF_PUBLISHED: publishedDir,
      ...(callbacksDir ? { CTF_CALLBACKS: callbacksDir } : {})
    };
    if (containers?.extraEnv) {
      for (const [key, value] of Object.entries(containers.extraEnv)) {
        if (CONTAINER_ENV_WHITELIST.has(key) && typeof value === 'string' && value) env[key] = value;
      }
    }
    return env;
  }

  private exit(job: Job, code: number | null, signal: NodeJS.Signals | null) {
    job.exitCode = code;
    job.signal = signal;
    if (job.state === 'running') job.state = 'exited';
    job.exited.resolve();
    void this.reap(job);
  }

  private stop(job: Job, state: 'timed_out' | 'cancelled') {
    if (job.state !== 'running') return;
    if (job.probes?.kill) { job.probes.kill(state); return; }
    job.state = state;
    void this.reap(job);
  }

  private reap(job: Job): Promise<void> {
    job.reaping ??= this.killGroup(job).then(() => this.finish(job));
    return job.reaping;
  }

  /** SIGTERM to the whole group, SIGKILL after the grace period, then wait until no member remains. */
  private async killGroup(job: Job) {
    if (!job.child) return;
    if (job.container) return this.killContainerGroup(job, job.container);
    const pid = job.child.pid!;
    this.signalGroup(pid, 'SIGTERM');
    const escalate = setTimeout(() => this.signalGroup(pid, 'SIGKILL'), JOB_KILL_GRACE_MS);
    const gone = await waitFor(() => !this.groupAlive(pid), JOB_KILL_GRACE_MS + 1000);
    clearTimeout(escalate);
    job.reapIncomplete = !gone;
  }

  private get docker() { return this.options.containers?.docker ?? this.options.hostEnv?.docker ?? 'docker'; }

  private signalGroup(pid: number, signal: NodeJS.Signals) {
    if (this.options.hostEnv) this.options.hostEnv.signalGroup(pid, signal); else signalGroup(pid, signal);
  }

  private groupAlive(pid: number) {
    return this.options.hostEnv ? this.options.hostEnv.groupAlive(pid) : groupAlive(pid);
  }

  private containerPath(path: string) {
    return (this.options.containers?.hostEnv ?? this.options.hostEnv)?.containerPath(path) ?? path;
  }

  /** Same escalation inside the container; the local `docker exec` client ending is not taken as the group ending. */
  private async killContainerGroup(job: Job, container: string) {
    const pidFile = `/tmp/ctf-jobs/${job.id}`;
    const inContainer = (script: string) => new Promise<number>(resolve => execFile(this.docker,
      ['exec', container, '/bin/sh', '-c', script], error => resolve(error ? Number((error as { code?: unknown }).code ?? 1) || 1 : 0)));
    const signal = (name: string) => inContainer(`[ -f ${pidFile} ] && kill -s ${name} -- -$(cat ${pidFile})`);
    // 0: a member is alive; 1: none; 2: the prologue has not recorded the group yet.
    const alive = async () => {
      const code = await inContainer(`[ -f ${pidFile} ] || exit 2; kill -0 -- -$(cat ${pidFile}) 2>/dev/null`);
      return code === 0 || (code === 2 && job.child?.exitCode === null && job.child?.signalCode === null);
    };
    await signal('TERM');
    const deadline = Date.now() + JOB_KILL_GRACE_MS + 1000;
    let escalated = false;
    while (await alive()) {
      if (Date.now() >= deadline) { job.reapIncomplete = true; break; }
      if (!escalated && Date.now() >= deadline - 1000) { escalated = true; await signal('KILL'); }
      await delay(100);
    }
    if (job.child) this.signalGroup(job.child.pid!, 'SIGTERM'); // the local client, once nothing it waits for remains
    if (job.state === 'exited' && job.exitCode === 127 && await inContainer(`[ -f ${pidFile}.missing ]`) === 0) {
      job.state = 'failed_to_start';
      job.exitCode = null;
    }
    await inContainer(`rm -f ${pidFile} ${pidFile}.missing`);
  }

  /** 單一 probe 的 host process group 終止；回傳是否未完全消失。 */
  private async killHostProbe(child: ChildProcess): Promise<boolean> {
    if (child.pid === undefined) return false;
    const pid = child.pid;
    this.signalGroup(pid, 'SIGTERM');
    const escalate = setTimeout(() => this.signalGroup(pid, 'SIGKILL'), JOB_KILL_GRACE_MS);
    const gone = await waitFor(() => !this.groupAlive(pid), JOB_KILL_GRACE_MS + 1000);
    clearTimeout(escalate);
    return !gone;
  }

  /**
   * 單一 probe 在容器內的收尾：群組仍有成員（含 prologue 尚未記錄、本地 client 仍在跑）就 TERM → KILL，需要時查缺指令
   * 標記，最後清掉該 probe 專屬的 pid 檔（key 每個 probe 唯一，並行不互撞）。群組是否存在用 `kill -s 0` 判定：映像的
   * /bin/sh（dash）不接受 `kill -0 -- -pgid`，那樣寫會看不見 client 結束後殘留的成員。
   */
  private async reapContainerProbe(child: ChildProcess, container: string, key: string, checkMissing: boolean): Promise<{ incomplete: boolean; missing: boolean }> {
    const pidFile = `/tmp/ctf-jobs/${key}`;
    const inContainer = (script: string) => new Promise<number>(resolve => execFile(this.docker,
      ['exec', container, '/bin/sh', '-c', script], error => resolve(error ? Number((error as { code?: unknown }).code ?? 1) || 1 : 0)));
    const signal = (name: string) => inContainer(`[ -f ${pidFile} ] && kill -s ${name} -- -$(cat ${pidFile})`);
    const alive = async () => {
      const code = await inContainer(`[ -f ${pidFile} ] || exit 2; kill -s 0 -- -$(cat ${pidFile}) 2>/dev/null`);
      return code === 0 || (code === 2 && child.exitCode === null && child.signalCode === null);
    };
    let incomplete = false;
    if (await alive()) {
      await signal('TERM');
      const deadline = Date.now() + JOB_KILL_GRACE_MS + 1000;
      let escalated = false;
      while (await alive()) {
        if (Date.now() >= deadline) { incomplete = true; break; }
        if (!escalated && Date.now() >= deadline - 1000) { escalated = true; await signal('KILL'); }
        await delay(100);
      }
    }
    if (child.pid !== undefined) this.signalGroup(child.pid, 'SIGTERM');
    const missing = checkMissing && await inContainer(`[ -f ${pidFile}.missing ]`) === 0;
    await inContainer(`rm -f ${pidFile} ${pidFile}.missing`);
    return { incomplete, missing };
  }

  private async finish(job: Job) {
    await Promise.race([job.closed.promise, delay(500)]);
    clearTimeout(job.timer);
    if (job.abort) job.signalOwner?.removeEventListener('abort', job.abort);
    const failedToStart = job.state === 'failed_to_start';
    // probes job 只看各 probe 是否讀到 EOF：job 層的 failed_to_start 只代表某個 probe 沒啟動，不代表其他 probe 的輸出完整。
    job.stdout.inputComplete = job.probes ? job.probes.streamsComplete.stdout : (failedToStart || !job.child || job.child.stdout!.readableEnded);
    job.stderr.inputComplete = job.probes ? job.probes.streamsComplete.stderr : (failedToStart || !job.child || job.child.stderr!.readableEnded);
    // 銷毀未達 EOF 的讀取端以釋放父行程端 fd；脫離行程組的子行程之後再寫入該管線會收到 EPIPE。
    if (!job.stdout.inputComplete) job.child?.stdout?.destroy();
    if (!job.stderr.inputComplete) job.child?.stderr?.destroy();
    closeStream(job.stdout);
    closeStream(job.stderr);
    const report = job.probes?.report;
    if (job.probes) delete job.probes.report;
    // 落定前回報一次；紀錄寫不進去由 trace.onFailure 停止 run，不能擋住 done。
    try { report?.(); } catch { /* 見上 */ }
    job.settled = true;
    job.done.resolve();
  }
}

function snapshot(job: Job) {
  return { job: job.id, state: job.state, exitCode: job.exitCode, signal: job.signal, reapIncomplete: job.reapIncomplete,
    ...(job.probes ? { probes: job.probes.results } : {}) };
}

/** A quick look at captured bytes only; neither this preview nor a null cursor proves complete evidence. */
function terminalSnapshot(job: Job) {
  // only closed streams have a final end, and only an interrupted job is likely to end with the line that explains it.
  const withTail = job.settled && (job.state === 'timed_out' || job.state === 'cancelled');
  return { ...snapshot(job), excerpts: {
    stdout: streamExcerpt(job.stdout, 'stdout', job.settled, withTail),
    stderr: streamExcerpt(job.stderr, 'stderr', job.settled, withTail)
  } };
}

export interface TailExcerpt {
  /** Byte offset of `data` in the captured stream; never below the prefix excerpt's end. */
  offset: number;
  encoding: 'utf8' | 'base64';
  data: string;
  /** Raw bytes covered by `data`. */
  length: number;
  /** The capture limit dropped later output, so this is the end of the captured window, not of the real output. */
  fromTruncatedStream: boolean;
}

/** The last `count` captured bytes, copied without joining the whole capture. */
function lastBytes(stream: Stream, count: number): Buffer {
  const parts: Buffer[] = [];
  let missing = count;
  for (let i = stream.chunks.length - 1; i >= 0 && missing > 0; i--) {
    const chunk = stream.chunks[i]!, part = chunk.subarray(Math.max(0, chunk.length - missing));
    parts.unshift(part);
    missing -= part.length;
  }
  return Buffer.concat(parts);
}

/** The end of the captured bytes that the prefix excerpt (`prefixLength` raw bytes) left out; never overlaps it. */
function tailExcerpt(stream: Stream, prefixLength: number): TailExcerpt {
  const window = lastBytes(stream, Math.min(stream.bytes - prefixLength, TAIL_EXCERPT_DATA_BYTES));
  // The window may open inside a codepoint: its remaining continuation bytes (at most three) are left to job.read.
  let start = 0;
  while (start < 3 && start < window.length && (window[start]! & 0xc0) === 0x80) start++;
  let data = '', length = 0;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(window.subarray(start));
    if (!CONTROL_CHARACTERS.test(text)) {
      let encodedBytes = 0;
      const kept: string[] = [];
      for (const character of Array.from(text).reverse()) {
        const cost = Buffer.byteLength(JSON.stringify(character)) - 2;
        if (encodedBytes + cost > TAIL_EXCERPT_DATA_BYTES) break;
        kept.push(character);
        length += Buffer.byteLength(character);
        encodedBytes += cost;
      }
      data = kept.reverse().join('');
    }
  } catch { /* Invalid UTF-8, including a cut final codepoint, is returned byte-exactly as base64. */ }
  const encoding = length > 0 ? 'utf8' as const : 'base64' as const;
  if (encoding === 'base64') {
    const bytes = window.subarray(Math.max(0, window.length - Math.floor(TAIL_EXCERPT_DATA_BYTES / 4) * 3));
    data = bytes.toString('base64');
    length = bytes.length;
  }
  return { offset: stream.bytes - length, encoding, data, length, fromTruncatedStream: stream.truncated };
}

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

/**
 * 把捕獲串流的前段收成 JSON 編碼後不超過 `maxBytes` 的預覽；`totalBytes` 是整個捕獲的長度，`length` 是預覽涵蓋的原始 bytes。
 */
function encodeBoundedExcerpt(prefix: Buffer, totalBytes: number, maxBytes: number): { encoding: 'utf8' | 'base64'; data: string; length: number } {
  let text: string | undefined;
  try {
    // Streaming decoding leaves a partial final codepoint for job.read instead of inventing a replacement.
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(prefix, { stream: prefix.length < totalBytes });
    if (!CONTROL_CHARACTERS.test(decoded)) text = decoded;
  } catch { /* Invalid UTF-8 is returned byte-exactly as base64. */ }
  if (text === undefined) {
    const bytes = prefix.subarray(0, Math.floor(maxBytes / 4) * 3);
    return { encoding: 'base64', data: bytes.toString('base64'), length: bytes.length };
  }
  let data = '', length = 0, encodedBytes = 0;
  for (const character of text) {
    const cost = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (encodedBytes + cost > maxBytes) break;
    data += character;
    length += Buffer.byteLength(character);
    encodedBytes += cost;
  }
  return { encoding: 'utf8', data, length };
}

function streamExcerpt(stream: Stream, name: 'stdout' | 'stderr', settled: boolean, withTail: boolean) {
  // Copy only the bounded prefix from host memory, never an editable output file or the entire stream.
  const prefix = Buffer.concat(stream.chunks, Math.min(stream.bytes, EXCERPT_DATA_BYTES));
  const { encoding, data, length } = encodeBoundedExcerpt(prefix, stream.bytes, EXCERPT_DATA_BYTES);
  return { stream: name, offset: 0, encoding, data, capturedLength: stream.bytes,
    previewOmitted: length < stream.bytes, truncated: stream.truncated,
    nextCursor: settled && length >= stream.bytes ? null : String(length),
    ...(withTail && stream.bytes > length ? { tail: tailExcerpt(stream, length) } : {}) };
}

/** Shape check only: 1–32 items, each a string of at most 4 KiB without `\0`. */
function checkArgv(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > ARGV_MAX_ITEMS) throw new JobRefused('argv');
  for (const item of value) {
    if (typeof item !== 'string' || item.includes('\0') || Buffer.byteLength(item) > ARG_MAX_BYTES) throw new JobRefused('argv');
  }
  return value as string[];
}

function checkProbes(value: unknown): JobProbeSpec[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) throw new JobRefused('probes');
  const names = new Set<string>();
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new JobRefused('probes');
    const { name, argv } = item as Record<string, unknown>;
    if (typeof name !== 'string' || !name.trim() || name.length > 64 || names.has(name)) throw new JobRefused('probes');
    names.add(name);
    return { name, argv: checkArgv(argv) };
  });
}

function boundedInt(value: unknown, fallback: number, min: number, max: number, code: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new JobRefused(code);
  return value;
}

function parseCursor(cursor: unknown, size: number): number {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  if (typeof cursor !== 'string' || !/^\d{1,15}$/.test(cursor)) throw new JobRefused('cursor');
  const offset = Number(cursor);
  if (offset > size) throw new JobRefused('cursor');
  return offset;
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function deferred(): Deferred {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(ready: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() >= deadline) return false;
    await delay(20);
  }
  return true;
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(-pid, signal); } catch { /* the group is already gone */ }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function openStream(path: string): Stream {
  return { path, fd: openSync(path, 'w'), bytes: 0, storedBytes: 0, droppedBytes: 0,
    inputComplete: false, truncated: false, chunks: [] };
}

function writeStream(stream: Stream, chunk: Buffer) {
  if (stream.fd < 0) return;
  const room = JOB_OUTPUT_LIMIT - stream.bytes;
  if (chunk.length > room) {
    stream.truncated = true;
    stream.droppedBytes += chunk.length - room;
  }
  const part = chunk.subarray(0, Math.min(room, chunk.length));
  if (part.length > 0) {
    stream.storedBytes += writeSync(stream.fd, part);
    stream.chunks.push(Buffer.from(part));
    stream.bytes += part.length;
  }
}

/** 串流的紀錄事實：實際存檔位元組數、是否截斷、是否收到 EOF 且未截斷。 */
function streamMetadata(stream: Stream) {
  return { bytes: stream.storedBytes, truncated: stream.truncated, complete: stream.inputComplete && !stream.truncated };
}

function closeStream(stream: Stream) {
  if (stream.fd < 0) return;
  closeSync(stream.fd);
  stream.fd = -1;
}

function readRange(path: string, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, offset);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}
