// Managed jobs, executed host-side or in a per-session tool container. argv runs directly with no shell, each job in its own process
// group, with a whitelisted environment and /dev/null on stdin. Every handle is checked against the caller's binding.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** Bytes per `job.read` page; well below the tool result limit in agent.ts. */
export const JOB_PAGE_BYTES = 32768;
/** Stored bytes per output stream; anything past this is dropped and the stream is marked truncated. */
export const JOB_OUTPUT_LIMIT = 1048576;
/** Grace between SIGTERM and SIGKILL for a job's process group. */
export const JOB_KILL_GRACE_MS = 2000;
export const SESSION_JOB_LIMIT = 2;
export const CHALLENGE_JOB_LIMIT = 8;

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

export type JobState = 'running' | 'exited' | 'timed_out' | 'cancelled' | 'failed_to_start';

/** 一個批次 probe：同一 job 內序列或並行執行的具名 argv。 */
export interface JobProbeSpec { name: string; argv: string[] }
/** 每個已執行 probe 的宿主摘要；完整輸出仍在 job 的 stdout／stderr 串流。 */
export interface JobProbeResult {
  name: string; exitCode: number | null; timedOut: boolean;
  stdoutBytes: number; stderrBytes: number; stdoutSha256: string; stderrSha256: string;
  /** 在 job stdout／stderr 串流中的起始 offset；多 probe 時用來精確選取單一 probe 的輸出。 */
  stdoutOffset?: number; stderrOffset?: number;
  failedToStart?: true;
}
/** 單一 job 內 probes 的並行上限；避免放大容器 CPU／pids 壓力。 */
export const PROBE_PARALLEL_LIMIT = 4;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** The caller's binding. A handle is valid only for the same session and challenge. */
export interface JobBinding {
  sessionId: string;
  challengeId: string;
  workDir: string;
  materialsDir: string;
  publishedDir: string;
  /** Host-owned callback body directory; mounted read-only in containers and exposed as $CTF_CALLBACKS when present. */
  callbacksDir?: string;
}

type JobOwner = Pick<JobBinding, 'sessionId' | 'challengeId'>;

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
interface Deferred { promise: Promise<void>; resolve: () => void }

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
  /** Whitelisted extra container-only environment variables (e.g. CTF_DEPS). */
  extraEnv?: Readonly<Record<string, string>>;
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
 * One container per solving session, created at its first job and reused until `removeAll` at the end of the run.
 * `--init` reaps orphans, so a cancelled group leaves no zombie members; materials and published are read-only.
 * Network defaults to none: job network scope is still open.
 */
export class ToolContainers implements JobContainers {
  readonly path: string;
  readonly docker: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  private readonly started = new Map<string, Promise<string>>();
  private readonly limitArgs: string[];
  constructor(private readonly options: { image: string; prefix: string; network?: string; user?: string; path?: string; docker?: string;
    /** Extra read-only mounts shared by every session container, e.g. prefetched crates/deps. */
    mounts?: ReadonlyArray<{ source: string; target: string }>;
    /** Extra environment variables passed only in container mode after whitelist filtering. */
    extraEnv?: Readonly<Record<string, string>>;
    /** Overrides for DEFAULT_CONTAINER_LIMITS; the caps themselves are always applied. */
    limits?: Partial<ContainerLimits> }) {
    this.path = options.path ?? TOOL_IMAGE_PATH;
    this.docker = options.docker ?? 'docker';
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
    const docker = (args: string[]) => new Promise<{ ok: boolean; stderr: string }>(resolve =>
      execFile(this.docker, args, (error, _stdout, stderr) => resolve({ ok: !error, stderr: String(stderr ?? '') })));
    if ((await docker(['rm', '-f', ...owned.map(([, name]) => name)])).ok) return;
    let left = 0, unknown = 0;
    for (const [session, name] of owned) {
      const probe = await docker(['container', 'inspect', '--format', '{{.Id}}', name]);
      if (!probe.ok && /no such (container|object)/i.test(probe.stderr)) continue;
      if (probe.ok) left++; else unknown++;
      this.started.set(session, Promise.resolve(name));
    }
    if (left || unknown) throw new Error(`tool containers not removed: ${left} still present, ${unknown} unknown`);
  }

  private start(b: JobBinding): Promise<string> {
    const name = `${this.options.prefix}-${b.sessionId}`.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 120);
    const user = this.options.user ?? `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
    const args = ['run', '-d', '--init', '--name', name, '--network', this.options.network ?? 'none', '--user', user,
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', ...this.limitArgs, '-v', `${b.workDir}:${b.workDir}`,
      '-v', `${b.materialsDir}:${b.materialsDir}:ro`, '-v', `${b.publishedDir}:${b.publishedDir}:ro`,
      ...(b.callbacksDir ? ['-v', `${b.callbacksDir}:${b.callbacksDir}:ro`] : []),
      ...(this.options.mounts ?? []).flatMap(m => ['-v', `${m.source}:${m.target}:ro`]), this.options.image, 'sleep', 'infinity'];
    return new Promise((resolve, reject) => execFile(this.docker, args, error => error ? reject(new JobRefused('tool container')) : resolve(name)));
  }
}

// $0 is the job id; "$@" is argv. A missing program leaves a marker so the host reports failed_to_start, not the
// program's own exit 127. setsid makes the inner shell a group leader, so $$ is the group id to signal.
const CONTAINER_PROLOGUE = 'mkdir -p /tmp/ctf-jobs && { command -v -- "$1" >/dev/null 2>&1 || { : > "/tmp/ctf-jobs/$0.missing"; exit 127; }; } && ' +
  'exec /usr/bin/setsid -w /bin/sh -c \'echo $$ > "/tmp/ctf-jobs/$0" && exec "$@"\' "$0" "$@"';

interface Job {
  id: string;
  sessionId: string;
  challengeId: string;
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
  /** 只有 probes job 有：已開始 probe 的摘要與中止所有在途 probe 的入口。 */
  probes?: { results: JobProbeResult[]; kill?: (state: 'timed_out' | 'cancelled') => void };
}

export class JobManager {
  private readonly jobs = new Map<string, Job>();
  private readonly pathEnv: string;

  constructor(private readonly options: { jobsRoot: string; pathEnv?: string; containers?: JobContainers }) {
    this.pathEnv = options.pathEnv ?? process.env.PATH ?? '/usr/bin:/bin';
  }

  /** Starts a job; returns its handle, and its exit code if it ends within `wait_ms`. */
  async run(binding: JobBinding, args: Record<string, unknown>, operation?: { signal: AbortSignal; deadline: number; onRegistered: (id: string) => void }) {
    if (args.probes !== undefined) {
      if (args.argv !== undefined) throw new JobRefused('probes');
      if (args.parallel !== undefined && typeof args.parallel !== 'boolean') throw new JobRefused('probes');
      return this.runProbes(binding, checkProbes(args.probes), args.parallel === true, args, operation);
    }
    operation?.signal.throwIfAborted();
    const argv = checkArgv(args.argv);
    const timeoutMs = boundedInt(args.timeout_ms, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS, 'timeout');
    const waitMs = boundedInt(args.wait_ms, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS, 'wait');
    if (!isDirectory(binding.workDir)) throw new JobRefused('workdir');
    // Await the container before the capacity check, so the check and the registration below stay synchronous.
    const container = await this.options.containers?.container(binding);
    operation?.signal.throwIfAborted();
    this.assertCapacity(binding);

    const id = randomUUID();
    const dir = join(this.options.jobsRoot, binding.sessionId, id);
    mkdirSync(dir, { recursive: true });
    const stdout = openStream(join(dir, 'stdout.bin'));
    let stderr: Stream;
    try { stderr = openStream(join(dir, 'stderr.bin')); } catch (error) { closeStream(stdout); throw error; }
    let child: ChildProcess;
    try { child = container
      ? spawn(this.docker, ['exec', '-w', binding.workDir, container, '/usr/bin/env', '-i',
          ...Object.entries(this.childEnv(binding, this.options.containers!)).map(([k, v]) => `${k}=${v}`),
          '/bin/sh', '-c', CONTAINER_PROLOGUE, id, ...argv], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
      : spawn(argv[0]!, argv.slice(1), {
      cwd: binding.workDir,
      env: this.childEnv(binding),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true
    }); } catch (error) { closeStream(stdout); closeStream(stderr); throw error; }
    const job: Job = {
      id, sessionId: binding.sessionId, challengeId: binding.challengeId, state: 'running',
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
   * 批次 probes：同一個 job id 與串流內執行 1–16 個具名 argv；parallel 時最多 4 路並行。
   * 每個 probe 各自捕獲 stdout／stderr（各最多 JOB_OUTPUT_LIMIT）與獨立 timeout，完成後依輸入順序
   * 寫入 job 串流並附 host 分隔標記；deadline／取消中止所有在途 probe，未開始的不列入摘要。
   */
  private async runProbes(binding: JobBinding, probes: JobProbeSpec[], parallel: boolean, args: Record<string, unknown>, operation?: { signal: AbortSignal; deadline: number; onRegistered: (id: string) => void }) {
    operation?.signal.throwIfAborted();
    const timeoutMs = boundedInt(args.timeout_ms, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS, 'timeout');
    const waitMs = boundedInt(args.wait_ms, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS, 'wait');
    if (!isDirectory(binding.workDir)) throw new JobRefused('workdir');
    const container = await this.options.containers?.container(binding);
    operation?.signal.throwIfAborted();
    this.assertCapacity(binding);
    const id = randomUUID();
    const dir = join(this.options.jobsRoot, binding.sessionId, id);
    mkdirSync(dir, { recursive: true });
    const stdout = openStream(join(dir, 'stdout.bin'));
    let stderr: Stream;
    try { stderr = openStream(join(dir, 'stderr.bin')); } catch (error) { closeStream(stdout); throw error; }
    const job: Job = {
      id, sessionId: binding.sessionId, challengeId: binding.challengeId, state: 'running',
      exitCode: null, signal: null, reapIncomplete: false, settled: false, container,
      stdout, stderr, probes: { results: [] }, exited: deferred(), closed: deferred(), done: deferred()
    };
    this.jobs.set(id, job);
    operation?.onRegistered(id);

    type Capture = { chunks: Buffer[]; bytes: number; truncated: boolean };
    type Active = {
      index: number; spec: JobProbeSpec; key: string; child?: ChildProcess; out: Capture; err: Capture;
      exitCode: number | null; signal: NodeJS.Signals | null; failedToStart: boolean; timedOut: boolean; settled: boolean;
      timer?: NodeJS.Timeout; done: Deferred; kill: () => Promise<void>;
    };
    const emptyCapture = (): Capture => ({ chunks: [], bytes: 0, truncated: false });
    const collect = (cap: Capture, chunk: Buffer) => {
      const room = JOB_OUTPUT_LIMIT - cap.bytes;
      if (chunk.length > room) cap.truncated = true;
      const part = chunk.subarray(0, Math.min(room, chunk.length));
      if (part.length > 0) { cap.chunks.push(Buffer.from(part)); cap.bytes += part.length; }
    };
    const results: (JobProbeResult | null)[] = probes.map(() => null);
    const pending = new Map<number, { out: Capture; err: Capture }>();
    const active = new Set<Active>();
    const killPromises: Promise<void>[] = [];
    let emitted = 0, next = 0, anyFailed = false, anyTimedOut = false;
    const stateOf = (): JobState => job.state;
    const requestStop = (state: 'timed_out' | 'cancelled') => {
      if (stateOf() !== 'running') return;
      job.state = state;
      for (const run of active) killPromises.push(run.kill());
    };
    job.probes!.kill = requestStop;
    const onAbort = () => requestStop(operation?.signal.reason === 'deadline' ? 'timed_out' : 'cancelled');
    operation?.signal.addEventListener('abort', onAbort, { once: true });
    if (operation?.signal.aborted) onAbort();

    const childFor = (probe: JobProbeSpec, key: string) => container
      ? spawn(this.docker, ['exec', '-w', binding.workDir, container, '/usr/bin/env', '-i',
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
      const timedOut = run.timedOut || stateOf() === 'timed_out';
      if (timedOut) anyTimedOut = true;
      if (failedToStart) anyFailed = true;
      const result: JobProbeResult = {
        name: run.spec.name, exitCode: failedToStart ? null : run.exitCode, timedOut,
        stdoutBytes: run.out.bytes, stderrBytes: run.err.bytes,
        stdoutSha256: sha256(Buffer.concat(run.out.chunks)), stderrSha256: sha256(Buffer.concat(run.err.chunks)),
        ...(failedToStart ? { failedToStart: true as const } : {})
      };
      results[run.index] = result;
      pending.set(run.index, { out: run.out, err: run.err });
      job.probes!.results = results.filter((r): r is JobProbeResult => r !== null);
      if (!failedToStart) { job.exitCode = run.exitCode; job.signal = run.signal; }
      flush();
      run.done.resolve();
    };
    const launch = (index: number, probe: JobProbeSpec): Promise<void> => {
      const run: Active = {
        index, spec: probe, key: `${id}-p${index}`, out: emptyCapture(), err: emptyCapture(),
        exitCode: null, signal: null, failedToStart: false, timedOut: false, settled: false, done: deferred(),
        kill: async () => {}
      };
      run.kill = async () => {
        if (run.settled || run.child?.pid === undefined) return;
        const incomplete = container ? await this.killContainerProbe(run.child, container, run.key) : await this.killHostProbe(run.child);
        if (incomplete) job.reapIncomplete = true;
      };
      let child: ChildProcess;
      try { child = childFor(probe, run.key); } catch {
        complete(run, true);
        return run.done.promise;
      }
      run.child = child;
      active.add(run);
      child.stdout!.on('data', (chunk: Buffer) => collect(run.out, chunk));
      child.stderr!.on('data', (chunk: Buffer) => collect(run.err, chunk));
      child.once('exit', (code, signal) => { run.exitCode = code; run.signal = signal; });
      child.once('error', () => { if (child.pid === undefined) { run.failedToStart = true; complete(run, true); } });
      child.once('close', () => complete(run, run.failedToStart));
      run.timer = setTimeout(() => {
        if (run.settled) return;
        run.timedOut = true;
        killPromises.push(run.kill());
      }, timeoutMs);
      return run.done.promise;
    };
    const worker = async () => {
      while (stateOf() === 'running') {
        const index = next++;
        if (index >= probes.length) return;
        await launch(index, probes[index]!);
      }
    };
    const pool = (async () => {
      const limit = parallel ? Math.min(PROBE_PARALLEL_LIMIT, probes.length) : 1;
      await Promise.all(Array.from({ length: limit }, () => worker()));
      await Promise.all(killPromises);
      operation?.signal.removeEventListener('abort', onAbort);
      flush();
      if (stateOf() === 'running') job.state = anyTimedOut ? 'timed_out' : anyFailed ? 'failed_to_start' : 'exited';
      job.closed.resolve(); job.exited.resolve();
      await this.finish(job);
    })();
    const handled = pool.catch(async () => {
      if (stateOf() === 'running') job.state = 'failed_to_start';
      await Promise.all(killPromises);
      operation?.signal.removeEventListener('abort', onAbort);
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

  async cancelAll(sessionId?: string): Promise<void> {
    const jobs = [...this.jobs.values()].filter(j => (!sessionId || j.sessionId === sessionId) && !j.settled);
    for (const job of jobs) this.stop(job, 'cancelled');
    await Promise.all(jobs.map(j => j.done.promise));
  }

  private own(binding: JobOwner, handle: unknown): Job {
    const job = typeof handle === 'string' ? this.jobs.get(handle) : undefined;
    if (!job || job.sessionId !== binding.sessionId || job.challengeId !== binding.challengeId) throw new JobRefused('job handle');
    return job;
  }

  private assertCapacity(binding: JobBinding) {
    const active = [...this.jobs.values()].filter(job => !job.settled || job.reapIncomplete);
    if (active.filter(job => job.sessionId === binding.sessionId).length >= SESSION_JOB_LIMIT) throw new JobRefused('session job limit');
    if (active.filter(job => job.challengeId === binding.challengeId).length >= CHALLENGE_JOB_LIMIT) throw new JobRefused('challenge job limit');
  }

  /** Whitelist only: no provider, RPC or platform credential is ever passed to a job. */
  private childEnv(binding: JobBinding, containers?: JobContainers): Record<string, string> {
    const env: Record<string, string> = {
      PATH: containers?.path ?? this.pathEnv,
      HOME: binding.workDir,
      TMPDIR: binding.workDir,
      LANG: 'C.UTF-8',
      CTF_WORK: binding.workDir,
      CTF_MATERIALS: binding.materialsDir,
      CTF_PUBLISHED: binding.publishedDir,
      ...(binding.callbacksDir ? { CTF_CALLBACKS: binding.callbacksDir } : {})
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
    signalGroup(pid, 'SIGTERM');
    const escalate = setTimeout(() => signalGroup(pid, 'SIGKILL'), JOB_KILL_GRACE_MS);
    const gone = await waitFor(() => !groupAlive(pid), JOB_KILL_GRACE_MS + 1000);
    clearTimeout(escalate);
    job.reapIncomplete = !gone;
  }

  private get docker() { return this.options.containers?.docker ?? 'docker'; }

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
    if (job.child) signalGroup(job.child.pid!, 'SIGTERM'); // the local client, once nothing it waits for remains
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
    signalGroup(pid, 'SIGTERM');
    const escalate = setTimeout(() => signalGroup(pid, 'SIGKILL'), JOB_KILL_GRACE_MS);
    const gone = await waitFor(() => !groupAlive(pid), JOB_KILL_GRACE_MS + 1000);
    clearTimeout(escalate);
    return !gone;
  }

  /** 單一 probe 在容器內的 process group 終止；使用 probe 專屬 pidFile，避免並行互撞。 */
  private async killContainerProbe(child: ChildProcess, container: string, key: string): Promise<boolean> {
    const pidFile = `/tmp/ctf-jobs/${key}`;
    const inContainer = (script: string) => new Promise<number>(resolve => execFile(this.docker,
      ['exec', container, '/bin/sh', '-c', script], error => resolve(error ? Number((error as { code?: unknown }).code ?? 1) || 1 : 0)));
    const signal = (name: string) => inContainer(`[ -f ${pidFile} ] && kill -s ${name} -- -$(cat ${pidFile})`);
    const alive = async () => {
      const code = await inContainer(`[ -f ${pidFile} ] || exit 2; kill -0 -- -$(cat ${pidFile}) 2>/dev/null`);
      return code === 0 || (code === 2 && child.exitCode === null && child.signalCode === null);
    };
    await signal('TERM');
    const deadline = Date.now() + JOB_KILL_GRACE_MS + 1000;
    let escalated = false, incomplete = false;
    while (await alive()) {
      if (Date.now() >= deadline) { incomplete = true; break; }
      if (!escalated && Date.now() >= deadline - 1000) { escalated = true; await signal('KILL'); }
      await delay(100);
    }
    if (child.pid !== undefined) signalGroup(child.pid, 'SIGTERM');
    await inContainer(`rm -f ${pidFile} ${pidFile}.missing`);
    return incomplete;
  }

  private async finish(job: Job) {
    await Promise.race([job.closed.promise, delay(500)]);
    clearTimeout(job.timer);
    if (job.abort) job.signalOwner?.removeEventListener('abort', job.abort);
    const failedToStart = job.state === 'failed_to_start';
    job.stdout.inputComplete = failedToStart || !job.child || job.child.stdout!.readableEnded;
    job.stderr.inputComplete = failedToStart || !job.child || job.child.stderr!.readableEnded;
    // 銷毀未達 EOF 的讀取端以釋放父行程端 fd；脫離行程組的子行程之後再寫入該管線會收到 EPIPE。
    if (!job.stdout.inputComplete) job.child?.stdout?.destroy();
    if (!job.stderr.inputComplete) job.child?.stderr?.destroy();
    closeStream(job.stdout);
    closeStream(job.stderr);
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

function streamExcerpt(stream: Stream, name: 'stdout' | 'stderr', settled: boolean, withTail: boolean) {
  // Copy only the bounded prefix from host memory, never an editable output file or the entire stream.
  const prefix = Buffer.concat(stream.chunks, Math.min(stream.bytes, EXCERPT_DATA_BYTES));
  let text: string | undefined;
  try {
    // Streaming decoding leaves a partial final codepoint for job.read instead of inventing a replacement.
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(prefix, { stream: prefix.length < stream.bytes });
    if (!CONTROL_CHARACTERS.test(decoded)) text = decoded;
  } catch { /* Invalid UTF-8 is returned byte-exactly as base64. */ }
  let encoding: 'utf8' | 'base64';
  let data: string;
  let length: number;
  if (text === undefined) {
    encoding = 'base64';
    const bytes = prefix.subarray(0, Math.floor(EXCERPT_DATA_BYTES / 4) * 3);
    data = bytes.toString('base64');
    length = bytes.length;
  } else {
    encoding = 'utf8';
    data = '';
    length = 0;
    let encodedBytes = 0;
    for (const character of text) {
      const cost = Buffer.byteLength(JSON.stringify(character)) - 2;
      if (encodedBytes + cost > EXCERPT_DATA_BYTES) break;
      data += character;
      length += Buffer.byteLength(character);
      encodedBytes += cost;
    }
  }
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
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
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
