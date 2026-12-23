import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type RunBudget } from '../../apps/launcher/src/control-service.js';
import {
  JOB_OUTPUT_LIMIT, JOB_PAGE_BYTES, JobManager, JobRefused, TAIL_EXCERPT_DATA_BYTES, ToolContainers, stripExcerptsTail, type JobBinding
} from '../../apps/launcher/src/job-tools.js';
import { messageOf } from './helpers/control-service-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createNativeFixture } from './helpers/native-dispatch-fixture.js';
import { internalsOf } from './helpers/control-service-internals.js';

// Managed job contracts (V17-P6): JobManager terminal excerpts, the materials/published contract and the G-V5 process
// rules (job-tools), then the V14-2A opt-in running handle, cleanup when its execution ends and the tail preview of
// interrupted jobs through ControlService. Short local node/sh processes and a fake docker script only; no model, no
// real container, no network. Every case owns its temporary root, store and service through its own cleanup registry.

const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

// ---------------------------------------------------------------- JobManager (job-tools)

// Criteria follow the G (solver workspace/HTTP/job) design verification section, now in git history at 8b00c8a9.
const SENTINEL_NAME = 'CTF_PROBE_SENTINEL';
const SENTINEL_VALUE = 'probe-sentinel-7f3a9c';

let root: string;
let jobsRoot: string;

/** Per-case job root; the sentinel variable is present in the launcher environment only while the case runs. */
function jobTree(): void {
  root = temp.tempDir('job-tools-');
  jobsRoot = join(root, 'jobs');
  process.env[SENTINEL_NAME] = SENTINEL_VALUE;
  temp.register(() => { delete process.env[SENTINEL_NAME]; });
}

function binding(sessionId: string, challengeId = 'ch-x'): JobBinding {
  const base = join(root, challengeId);
  const workDir = join(base, sessionId, 'work');
  const materialsDir = join(base, 'materials');
  const publishedDir = join(base, 'published');
  for (const dir of [workDir, materialsDir, publishedDir]) mkdirSync(dir, { recursive: true });
  return { sessionId, challengeId, workDir, materialsDir, publishedDir };
}

function delay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitUntil(ready: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await delay(20);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Polls until the process no longer exists (a reaped process is required; a zombie still counts as alive). */
async function waitGone(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (alive(pid)) {
    if (Date.now() > deadline) return false;
    await delay(20);
  }
  return true;
}

/** Reads a stream until its last page (`done`), returning the concatenated bytes and the final job snapshot. */
async function readAll(manager: JobManager, b: JobBinding, job: string, stream: 'stdout' | 'stderr') {
  const chunks: Buffer[] = [];
  const pageSizes: number[] = [];
  let cursor = '0';
  for (let i = 0; i < 10000; i++) {
    const page = manager.read(b, { job, stream, cursor });
    const bytes = Buffer.from(page.data, 'base64');
    if (bytes.length > 0) {
      chunks.push(bytes);
      pageSizes.push(bytes.length);
    }
    if (page.done) return { bytes: Buffer.concat(chunks), pageSizes, last: page };
    if (page.nextCursor !== null) cursor = page.nextCursor;
    if (bytes.length === 0) await delay(20);
  }
  throw new Error('stream did not finish');
}

function statRealpath(path: string): string {
  return realpathSync(path);
}

describe('job.run terminal excerpts', () => {
  beforeEach(jobTree);

  const cases = [
    { name: 'empty streams', expression: 'Buffer.alloc(0)', bytes: Buffer.alloc(0), encoding: 'utf8', previewBytes: 0 },
    { name: 'readable multibyte text', expression: "Buffer.from('错误：缺少参数\\n')", bytes: Buffer.from('错误：缺少参数\n'), encoding: 'utf8', previewBytes: 22 },
    { name: 'invalid UTF-8 binary', expression: 'Buffer.from([255,0,195,40])', bytes: Buffer.from([255, 0, 195, 40]), encoding: 'base64', previewBytes: 4 },
    { name: 'binary control bytes', expression: 'Buffer.from([0,1,2,65])', bytes: Buffer.from([0, 1, 2, 65]), encoding: 'base64', previewBytes: 4 },
    { name: 'UTF-8 BOM', expression: "Buffer.from('\\ufefftext')", bytes: Buffer.from('\ufefftext'), encoding: 'utf8', previewBytes: 7 },
    { name: 'multibyte preview boundary', expression: "Buffer.from('a'.repeat(2047)+'中尾')", bytes: Buffer.from('a'.repeat(2047) + '中尾'), encoding: 'utf8', previewBytes: 2047 },
    { name: 'escaped text budget', expression: "Buffer.from('\\n'.repeat(3000))", bytes: Buffer.from('\n'.repeat(3000)), encoding: 'utf8', previewBytes: 1024 },
    { name: 'binary preview budget', expression: 'Buffer.alloc(4096,255)', bytes: Buffer.alloc(4096, 255), encoding: 'base64', previewBytes: 1536 },
    { name: 'omitted preview without source truncation', expression: 'Buffer.alloc(4096,97)', bytes: Buffer.alloc(4096, 97), encoding: 'utf8', previewBytes: 2048 },
    { name: 'source truncation', expression: 'Buffer.alloc(1048577,97)', bytes: Buffer.alloc(1048576, 97), encoding: 'utf8', previewBytes: 2048, truncated: true }
  ];

  it.each(cases)('$name retains byte-exact continuation for both streams', async ({ name, expression, bytes, encoding, previewBytes, truncated }) => {
    const manager = new JobManager({ jobsRoot });
    const b = binding(`excerpt-${name.replaceAll(' ', '-')}`);
    const started = await manager.run(b, {
      argv: [process.execPath, '-e', `const b=${expression};process.stdout.write(b);process.stderr.write(b);`], wait_ms: 5000
    });
    const terminal = await manager.waitSettled(b, started.job);
    expect(terminal).toMatchObject({ job: started.job, state: 'exited', exitCode: 0, signal: null, reapIncomplete: false });
    for (const stream of ['stdout', 'stderr'] as const) {
      const preview = terminal.excerpts[stream];
      expect(preview).toMatchObject({
        stream, offset: 0, encoding, capturedLength: bytes.length,
        previewOmitted: bytes.length > previewBytes, truncated: truncated ?? false,
        nextCursor: bytes.length > previewBytes ? String(previewBytes) : null
      });
      expect(Buffer.byteLength(JSON.stringify(preview.data)) - 2).toBeLessThanOrEqual(2048);
      const prefix = Buffer.from(preview.data, preview.encoding);
      expect(prefix).toEqual(bytes.subarray(0, previewBytes));
      const chunks = [prefix];
      let cursor = preview.nextCursor;
      while (cursor !== null) {
        const page = manager.read(b, { job: terminal.job, stream, cursor });
        expect(page.offset).toBe(Number(cursor));
        chunks.push(Buffer.from(page.data, 'base64'));
        cursor = page.nextCursor;
      }
      expect(Buffer.concat(chunks)).toEqual(bytes);
      // Neither paging nor cancellation gains a new output field.
      expect(manager.read(b, { job: terminal.job, stream })).not.toHaveProperty('excerpts');
    }
    expect(await manager.cancel(b, terminal.job)).not.toHaveProperty('excerpts');
  });

  it('returns a short stderr error and empty stdout from captured memory', async () => {
    const manager = new JobManager({ jobsRoot });
    const b = binding('excerpt-error');
    const started = await manager.run(b, {
      argv: [process.execPath, '-e', "process.stderr.write('missing input\\n');process.exitCode=2"], wait_ms: 5000
    });
    await manager.waitSettled(b, started.job);
    writeFileSync(join(jobsRoot, b.sessionId, started.job, 'stderr.bin'), 'edited file');
    const terminal = await manager.waitSettled(b, started.job);
    expect(terminal).toMatchObject({ state: 'exited', exitCode: 2, signal: null, reapIncomplete: false });
    expect(terminal.excerpts).toEqual({
      stdout: { stream: 'stdout', offset: 0, encoding: 'utf8', data: '', capturedLength: 0, previewOmitted: false, truncated: false, nextCursor: null },
      stderr: { stream: 'stderr', offset: 0, encoding: 'utf8', data: 'missing input\n', capturedLength: 14, previewOmitted: false, truncated: false, nextCursor: null }
    });
  });

  it.each(['timed_out', 'cancelled'] as const)('retains partial dual-stream output when %s', async state => {
    const manager = new JobManager({ jobsRoot });
    const b = binding(`excerpt-${state}`);
    const controller = new AbortController();
    const started = await manager.run(b, {
      argv: [process.execPath, '-e', "process.stdout.write('partial out');process.stderr.write('partial err');setInterval(()=>{},1000)"],
      wait_ms: 0, timeout_ms: state === 'timed_out' ? 1500 : 60000
    }, { signal: controller.signal, deadline: Date.now() + 60000, onRegistered: () => {} });
    expect(started).not.toHaveProperty('excerpts');
    try {
      await waitUntil(() => manager.read(b, { job: started.job, stream: 'stderr' }).data.length > 0);
      if (state === 'cancelled') controller.abort();
      const terminal = await manager.waitSettled(b, started.job);
      expect(terminal).toMatchObject({ state, reapIncomplete: false });
      expect(terminal.excerpts).toEqual({
        stdout: { stream: 'stdout', offset: 0, encoding: 'utf8', data: 'partial out', capturedLength: 11, previewOmitted: false, truncated: false, nextCursor: null },
        stderr: { stream: 'stderr', offset: 0, encoding: 'utf8', data: 'partial err', capturedLength: 11, previewOmitted: false, truncated: false, nextCursor: null }
      });
    } finally { await manager.cancelAll(); }
  });
});

describe('job.run materials/published contract', () => {
  beforeEach(jobTree);

  const text = async (manager: JobManager, b: JobBinding, job: string) => (await readAll(manager, b, job, 'stdout')).bytes.toString('utf8');

  it('exposes CTF_WORK, CTF_MATERIALS and CTF_PUBLISHED in local mode with work as cwd', async () => {
    const manager = new JobManager({ jobsRoot });
    const b = binding('s-contract-local');
    writeFileSync(join(b.materialsDir, 'attachment.bin'), Buffer.from([0, 1, 2, 255]));
    const started = await manager.run(b, {
      argv: ['sh', '-c', 'pwd -P; test ! -e materials && echo no-virtual-root; printf "%s\\n" "$CTF_WORK|$CTF_MATERIALS|$CTF_PUBLISHED"; wc -c < "$CTF_MATERIALS/attachment.bin"'], wait_ms: 5000
    });
    expect(started.state).toBe('exited');
    const out = await text(manager, b, started.job);
    expect(out).toContain('no-virtual-root');
    expect(out).toContain(`${b.workDir}|${b.materialsDir}|${b.publishedDir}`);
    expect(out.split('\n')[0]).toBe(statRealpath(b.workDir));
    expect(out).toMatch(/\b4\s*$/);
  });

  it('passes the same variables to docker exec and mounts materials and published read-only', async () => {
    const base = mkdtempSync(join(root, 'docker-contract-'));
    const fake = join(base, 'docker');
    // Records every argv line; `run` prints a name, `exec` prints its own argv for the job output.
    writeFileSync(fake, `#!/bin/sh\necho "$*" >> "${base}/calls"\ncase "$1" in exec) case "$*" in *"kill -"*) exit 1 ;; esac; printf "%s" "$*" ;; esac\nexit 0\n`, { mode: 0o755 });
    const b = binding('s-contract-docker');
    const containers = new ToolContainers({ image: 'img', prefix: 'ctf-contract', docker: fake });
    const manager = new JobManager({ jobsRoot, containers });
    const started = await manager.run(b, { argv: ['true'], wait_ms: 5000 });
    await manager.waitSettled(b, started.job);
    const calls = readFileSync(join(base, 'calls'), 'utf8').split('\n');
    const run = calls.find(c => c.startsWith('run '))!;
    expect(run).toContain(`-v ${b.workDir}:${b.workDir} `);
    expect(run).toContain(`-v ${b.materialsDir}:${b.materialsDir}:ro`);
    expect(run).toContain(`-v ${b.publishedDir}:${b.publishedDir}:ro`);
    const exec = (await text(manager, b, started.job));
    expect(exec).toContain(`-w ${b.workDir} `);
    expect(exec).toContain(`CTF_WORK=${b.workDir}`);
    expect(exec).toContain(`CTF_MATERIALS=${b.materialsDir}`);
    expect(exec).toContain(`CTF_PUBLISHED=${b.publishedDir}`);
  });

  it('uses the preparation directory as cwd and CTF_WORK when the binding is redirected', async () => {
    const manager = new JobManager({ jobsRoot });
    const b = binding('s-contract-prep');
    const prepared = join(b.workDir, 'prep-1');
    mkdirSync(prepared, { recursive: true });
    const started = await manager.run({ ...b, workDir: prepared }, {
      argv: ['sh', '-c', 'pwd -P; printf %s "$CTF_WORK|$CTF_MATERIALS"'], wait_ms: 5000
    });
    const out = await text(manager, b, started.job);
    expect(out.split('\n')[0]).toBe(statRealpath(prepared));
    expect(out).toContain(`${prepared}|${b.materialsDir}`);
  });
});

describe('G-V5 managed jobs', () => {
  beforeEach(jobTree);

  // 1. 環境白名單：哨兵變數不可見，白名單變數存在。
  it('passes only the whitelisted environment, never the sentinel', async () => {
    const manager = new JobManager({ jobsRoot });
    const b = binding('s-env');
    const started = await manager.run(b, { argv: ['env'], wait_ms: 5000 });
    expect(started.state).toBe('exited');
    const { bytes } = await readAll(manager, b, started.job, 'stdout');
    const text = bytes.toString('utf8');
    expect(text).not.toContain(SENTINEL_NAME);
    expect(text).not.toContain(SENTINEL_VALUE);
    expect(text).toMatch(/^PATH=/m);
    expect(text).toMatch(/^HOME=/m);
    expect(text).toMatch(/^TMPDIR=/m);
    expect(text).toMatch(/^CTF_WORK=/m);
  });

  // 2. stdin 接 /dev/null：cat 讀到 EOF 立即返回。
  it('connects stdin to /dev/null so cat returns at once', async () => {
    const manager = new JobManager({ jobsRoot });
    const started = await manager.run(binding('s-stdin'), { argv: ['cat'], wait_ms: 5000 });
    expect(started.state).toBe('exited');
    expect(started.exitCode).toBe(0);
  });

  // 3. 超時：整個程序組（含孫程序）在超時後結束。
  it('kills the grandchild with the process group on timeout', async () => {
    const manager = new JobManager({ jobsRoot });
    const b = binding('s-timeout');
    const started = await manager.run(b, {
      argv: ['sh', '-c', 'sleep 60 & echo $! > pidfile; wait'], timeout_ms: 1500, wait_ms: 0
    });
    expect(started.state).toBe('running');
    const pidfile = join(b.workDir, 'pidfile');
    await waitUntil(() => existsSync(pidfile));
    const pid = Number(readFileSync(pidfile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    const last = (await readAll(manager, b, started.job, 'stdout')).last;
    expect(last.state).toBe('timed_out');
    expect(last.reapIncomplete).toBe(false);
    expect(await waitGone(pid)).toBe(true);
  });

  // 4. 取消：job.cancel 後孫程序不存在，狀態為 cancelled。
  it('kills the grandchild with the process group on cancel', async () => {
    const manager = new JobManager({ jobsRoot });
    const b = binding('s-cancel');
    const started = await manager.run(b, {
      argv: ['sh', '-c', 'sleep 60 & echo $! > pidfile; wait'], timeout_ms: 60000, wait_ms: 0
    });
    const pidfile = join(b.workDir, 'pidfile');
    await waitUntil(() => existsSync(pidfile));
    const pid = Number(readFileSync(pidfile, 'utf8'));
    expect(alive(pid)).toBe(true);
    const cancelled = await manager.cancel(b, started.job);
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.reapIncomplete).toBe(false);
    expect(await waitGone(pid)).toBe(true);
  });

  // 5. 續讀：超過 32 KiB 的輸出分頁讀完，拼接後與原輸出逐字節相等，最後一頁 done 為真。
  it('pages output by 32 KiB and reassembles it byte-exactly', async () => {
    const manager = new JobManager({ jobsRoot });
    const b = binding('s-page');
    const expected = Buffer.from(Array.from({ length: 100000 }, (_, i) => (i * 31) % 251));
    const started = await manager.run(b, {
      argv: [process.execPath, '-e', 'process.stdout.write(Buffer.from(Array.from({length:100000},(_,i)=>(i*31)%251)))'],
      wait_ms: 15000
    });
    expect(started.state).toBe('exited');
    const { bytes, pageSizes, last } = await readAll(manager, b, started.job, 'stdout');
    expect(pageSizes.length).toBeGreaterThan(1);
    expect(Math.max(...pageSizes)).toBeLessThanOrEqual(JOB_PAGE_BYTES);
    expect(bytes.equals(expected)).toBe(true);
    expect(last.done).toBe(true);
    expect(last.nextCursor).toBeNull();
    expect(last.truncated).toBe(false);
  });

  // 6. 輸出上限：超過 1 MiB 時標 truncated，保存字節數 ≤ 1 MiB（磁盤文件與續讀都核實）。
  it('caps stored output at 1 MiB and marks it truncated', async () => {
    const manager = new JobManager({ jobsRoot });
    const b = binding('s-cap');
    const started = await manager.run(b, {
      argv: [process.execPath, '-e', "process.stdout.write(Buffer.alloc(1572864, 97))"],
      wait_ms: 20000
    });
    const { bytes, last } = await readAll(manager, b, started.job, 'stdout');
    expect(last.truncated).toBe(true);
    expect(bytes.length).toBeLessThanOrEqual(JOB_OUTPUT_LIMIT);
    expect(bytes.length).toBe(JOB_OUTPUT_LIMIT);
    const onDisk = statSync(join(jobsRoot, b.sessionId, started.job, 'stdout.bin')).size;
    expect(onDisk).toBeLessThanOrEqual(JOB_OUTPUT_LIMIT);
  });

  // 7. 不存在的程序返回 failed_to_start。
  it('reports failed_to_start for a program that does not exist', async () => {
    const manager = new JobManager({ jobsRoot });
    const b = binding('s-missing');
    const started = await manager.run(b, { argv: ['ctf-probe-no-such-program'], wait_ms: 5000 });
    expect(started.state).toBe('failed_to_start');
    expect(started.exitCode).toBeNull();
  });

  // 8. 並行上限：同會話第三個被拒、另一會話仍可啟動；同題第九個被拒，另一題仍可啟動。
  it('enforces 2 jobs per session and 8 per challenge, without queueing', async () => {
    const manager = new JobManager({ jobsRoot });
    const running: Array<{ b: JobBinding; job: string }> = [];
    const start = async (b: JobBinding) => {
      const started = await manager.run(b, { argv: ['sleep', '30'], wait_ms: 0 });
      running.push({ b, job: started.job });
      return started;
    };
    try {
      const s1 = binding('cap-s1', 'cap-x');
      await start(s1);
      await start(s1);
      await expect(manager.run(s1, { argv: ['sleep', '30'], wait_ms: 0 })).rejects.toMatchObject({ code: 'session job limit' });

      const s2 = binding('cap-s2', 'cap-x');
      await start(s2);
      await start(s2);
      await start(binding('cap-s3', 'cap-x'));
      await start(binding('cap-s3', 'cap-x'));
      await start(binding('cap-s4', 'cap-x'));
      await start(binding('cap-s4', 'cap-x'));
      await expect(manager.run(binding('cap-s5', 'cap-x'), { argv: ['sleep', '30'], wait_ms: 0 }))
        .rejects.toMatchObject({ code: 'challenge job limit' });

      const other = await start(binding('cap-s6', 'cap-y'));
      expect(other.state).toBe('running');
    } finally {
      for (const { b, job } of running) await manager.cancel(b, job);
    }
  });

  // 9. 句柄隔離：另一會話或另一題讀取與取消均被拒，原會話仍可使用。
  it('refuses handles from another session or challenge', async () => {
    const manager = new JobManager({ jobsRoot });
    const owner = binding('h-owner', 'h-x');
    const started = await manager.run(owner, { argv: ['sleep', '30'], wait_ms: 0 });
    try {
      const intruder = binding('h-intruder', 'h-x');
      expect(() => manager.read(intruder, { job: started.job, stream: 'stdout' })).toThrow(JobRefused);
      await expect(manager.cancel(intruder, started.job)).rejects.toMatchObject({ code: 'job handle' });
      const otherChallenge = binding('h-owner', 'h-y');
      await expect(manager.cancel(otherChallenge, started.job)).rejects.toMatchObject({ code: 'job handle' });
      expect(manager.read(owner, { job: started.job, stream: 'stdout' }).state).toBe('running');
    } finally {
      await manager.cancel(owner, started.job);
    }
  });
});

// ---------------------------------------------------------------- V14-2A async job handles and tail preview (ControlService)

const ASYNC = { allowAsyncJobs: true } as const;
const HANG = 'setInterval(() => {}, 1000);';

/** Native dispatch path: `dispatch` registers the task call that names the child session, then the child's first message binds it. */
function fixture(budget: Partial<RunBudget> = {}) {
  const f = createNativeFixture(temp, { runId: 'jobs', budget }), { c, write } = f, store = f.store!;
  let n = 0;
  /** Runs `script` as work/<name>, so that its text is in no job argument. */
  const job = async (sid: string, script: string, args: Record<string, unknown> = {}, callID = `j${++n}`) => {
    await write(sid, `work/${callID}.cjs`, script);
    return c.handle(sid, 'tool.execute', { tool: 'job.run', callID, messageID: `m-${callID}`, args: { argv: [process.execPath, `${callID}.cjs`], ...args } }) as Promise<any>;
  };
  const resource = (callID: string) => c.resourceSnapshot().find(r => r.callID === callID);
  const row = (callID: string) => store.allRecords('jobs', 'X').find((r: any) => r.call_id === callID || r.callID === callID) as any;
  return { ...f, store, job, resource, row };
}

describe('V14-2A the running handle is opt-in', () => {
  it('is refused by default before a job admission, at the check and at the call', async () => {
    const f = fixture();
    await f.dispatch('s');
    const admitted = () => internalsOf(f.c).admittedJobs as number;
    const refused = (args: object) => messageOf(f.exec('s', 'job.run', { argv: ['true'], ...args }));
    expect(await refused({ wait_ms: 0 })).toBe('denied: async jobs disabled');
    expect(await messageOf(f.c.handle('s', 'tool.before', { tool: 'ctf_job_run', callID: 'b1', args: { argv: ['true'], wait_ms: 0 } }))).toBe('denied: async jobs disabled');
    expect(f.ops('tool.execute').at(-1)).toMatchObject({ allow: false, detail: { denialCategory: 'policy' } });
    expect([admitted(), f.c.resourceSnapshot().filter(r => r.tool === 'job.run')]).toEqual([0, []]);
    // The two blocking forms are untouched, wait_ms beside completion included.
    expect(await f.job('s', "process.stdout.write('done')")).toMatchObject({ state: 'exited', exitCode: 0, excerpts: { stdout: { data: 'done' } } });
    expect(await f.job('s', "process.stdout.write('done')", { wait_ms: 0, completion: 'terminal' })).toMatchObject({ state: 'exited', excerpts: { stdout: { data: 'done' } } });
    expect(admitted()).toBe(2);
  });

  it('an explicit false is the same as absent', async () => {
    const f = fixture({ allowAsyncJobs: false });
    await f.dispatch('s');
    expect(await messageOf(f.exec('s', 'job.run', { argv: ['true'], wait_ms: 0 }))).toBe('denied: async jobs disabled');
  });

  it('both limits are validated before the admission, whichever of them sets the wait', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const bad = [{ wait_ms: 0, timeout_ms: 600_001 }, { wait_ms: 0, timeout_ms: 0 }, { wait_ms: -1 }, { wait_ms: 30_001 }, { wait_ms: 1.5 }, { wait_ms: '0' }, { timeout_ms: 5_000, wait_ms: 30_001, completion: 'terminal' }];
    for (const args of bad) expect(await messageOf(f.exec('s', 'job.run', { argv: ['true'], ...args })), JSON.stringify(args)).toBe('denied: tool timeout');
    expect(await messageOf(f.exec('s', 'job.run', { argv: ['true'], wait_ms: 0, completion: 'later' }))).toBe('denied: job completion');
    expect(internalsOf(f.c).admittedJobs).toBe(0);
  });

  it('the plugin gets a transport limit for the wait it asked for, not for the job', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const limit = async (args: object) => (await f.c.handle('s', 'tool.before', { tool: 'ctf_job_run', callID: `t${Math.random()}`.replace('0.', ''), args: { argv: ['true'], ...args } }) as any).rpcTimeoutMs;
    expect(await limit({ wait_ms: 0, timeout_ms: 600_000 })).toBe(5_000);
    expect(await limit({ wait_ms: 30_000 })).toBe(35_000);
    expect(await limit({ wait_ms: 0, timeout_ms: 20_000, completion: 'terminal' })).toBe(29_000);
    expect(await limit({ timeout_ms: 20_000 })).toBe(29_000);
  });

  it('a handle is returned while the job runs; job.read and job.cancel work on it and the call settles once', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const started = await f.job('s', `process.stdout.write('ready');${HANG}`, { wait_ms: 0, timeout_ms: 20_000 }, 'run');
    expect(started).toMatchObject({ state: 'running', exitCode: null });
    expect(started).not.toHaveProperty('excerpts');
    expect(f.resource('run')).toMatchObject({ state: 'active', job: started.job });
    expect(f.row('run').status).toBe('running');
    await vi.waitFor(async () => expect(Buffer.from((await f.exec('s', 'job.read', { job: started.job, stream: 'stdout' })).data, 'base64').toString()).toBe('ready'));
    expect(await f.exec('s', 'job.cancel', { job: started.job })).toMatchObject({ state: 'cancelled' });
    await vi.waitFor(() => expect(f.resource('run')).toMatchObject({ state: 'settled', result: 'cancelled' }));
    expect(f.ops('tool.settled').filter(r => (r.detail as any).callID === 'run')).toHaveLength(1);
    expect(f.row('run').status).toBe('cancelled');
  });

  it('a job that ends inside the wait returns its result directly', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    expect(await f.job('s', "process.stdout.write('quick')", { wait_ms: 20_000 })).toMatchObject({ state: 'exited', exitCode: 0 });
  });

  it('is never available to the Verifier, while its blocking form reaches the next check', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    await f.write('s', 'work/c.txt', 'candidate');
    const { version } = await f.exec('s', 'package.publish', { candidate: { ref: await f.publish('s', 'work/c.txt'), start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
    await f.dispatch('v', { role: 'verifier', version });
    const run = (args: object) => messageOf(f.exec('v', 'job.run', { argv: ['true'], preparation: 'none', ...args }));
    expect(await run({ wait_ms: 0 })).toBe('denied: job arguments');
    expect(internalsOf(f.c).admittedJobs).toBe(0);
    expect(await run({ wait_ms: 0, completion: 'terminal' })).toBe('denied: preparation');
  });
});

describe('V14-2A background jobs end with their execution', { timeout: 20_000 }, () => {
  it('completion cancels them, a resume is refused until that is done, and the late result stays with the execution that started it', async () => {
    const f = fixture(ASYNC);
    const first = await f.dispatch('s');
    // Ignores the polite signal, so that the cleanup takes observable time.
    const { job } = await f.job('s', `process.on('SIGTERM', () => {});process.stdout.write('armed');${HANG}`, { wait_ms: 0, timeout_ms: 60_000 }, 'run');
    await vi.waitFor(async () => expect(Buffer.from((await f.exec('s', 'job.read', { job, stream: 'stdout' })).data, 'base64').toString()).toBe('armed'));
    await f.complete('s');
    const resume = (callID: string) => messageOf(f.before(callID, { subagent_type: 'domain-solver', background: true, task_id: 's' }));
    expect(await resume('early')).toBe('denied: dispatch: previous execution cleanup still in progress');
    await vi.waitFor(() => expect(internalsOf(f.c).cleaningSessions.size).toBe(0), { timeout: 10_000 });
    expect(f.resource('run')).toMatchObject({ state: 'settled', result: 'cancelled', execution: first });
    const second = await f.dispatch('s', { resume: true });
    expect(second).not.toBe(first);
    expect(f.row('run')).toMatchObject({ status: 'cancelled', execution_ref: first, message_id: 'm-run' });
  });

  it('a result stored after the session was bound again keeps the identity of its start', async () => {
    const f = fixture(ASYNC);
    const first = await f.dispatch('s');
    await f.job('s', HANG, { wait_ms: 0 }, 'run');
    const finish = vi.spyOn(f.store, 'finish');
    // The binding now names another message and execution, as it would after a resume.
    internalsOf(f.c).executions.get(first)!.state = 'completed';
    await f.dispatch('s', { resume: true });
    internalsOf(f.c).resources.get('s/run')!.controller.abort('execution ended');
    await vi.waitFor(() => expect(f.resource('run')!.state).toBe('settled'));
    expect(finish.mock.calls.filter(([, status]) => status === 'cancelled').map(([scope]) => scope)).toMatchObject([{ execution: first, call: 'run', session: 's' }]);
  });

  it('a blocking job is not touched by the end of the execution: its open RPC owns it', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const work = f.job('s', HANG, { timeout_ms: 1_500 }, 'run').catch((e: Error) => e);
    await vi.waitFor(() => expect(f.resource('run')?.job).toBeTypeOf('string'));
    await f.complete('s');
    expect(internalsOf(f.c).cleaningSessions.size).toBe(0);
    expect(f.resource('run')!.state).toBe('active');
    await work;
    expect(f.resource('run')).toMatchObject({ state: 'settled', result: 'timed_out' });
  });

  it('stopAll returns only after the terminal result of a background job is stored and settled', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    await f.job('s', HANG, { wait_ms: 0 }, 'run');
    await f.c.stopAll('test');
    expect(f.resource('run')).toMatchObject({ state: 'settled', result: 'cancelled' });
    expect(f.row('run').status).toBe('cancelled');
  });

  it('a job that never started and a terminal result that cannot be read both leave nothing pending', async () => {
    const f = fixture(ASYNC);
    await f.dispatch('s');
    const pending = (callID: string) => Promise.race([internalsOf(f.c).resourceTerminalDone.get(`s/${callID}`)!.then(() => 'resolved'), new Promise(r => setTimeout(r, 5_000, 'pending'))]);
    await expect(f.c.handle('s', 'tool.execute', { tool: 'job.run', callID: 'bad', args: { argv: [], wait_ms: 0 } })).rejects.toThrow('denied');
    expect(await pending('bad')).toBe('resolved');
    vi.spyOn(internalsOf(f.c).jobs, 'waitSettled').mockRejectedValueOnce(new Error('synthetic read failure'));
    await f.job('s', HANG, { wait_ms: 0 }, 'run');
    expect(await pending('run')).toBe('resolved');
    expect(f.resource('run')).toMatchObject({ state: 'unknown', result: 'cleanup_unknown' });
  });
});

describe('V14-2A tail preview of an interrupted job', { timeout: 20_000 }, () => {
  type Excerpt = { data: string; encoding: string; capturedLength: number; nextCursor: string | null; tail?: { offset: number; encoding: string; data: string; length: number; fromTruncatedStream: boolean } };
  /** Writes `bytes` (a JavaScript expression) to stdout, then hangs until the job limit. */
  async function interrupted(bytes: string, args: object = {}) {
    const f = fixture();
    await f.dispatch('s');
    const result = await f.job('s', `process.stdout.write(${bytes});${HANG}`, { timeout_ms: 1_500, ...args }, 'run');
    return { f, result, stdout: result.excerpts.stdout as Excerpt, stderr: result.excerpts.stderr as Excerpt };
  }
  const prefixEnd = (e: Excerpt) => Number(e.nextCursor);

  it('a timed-out job shows the end of its output after the prefix, for this reply only', async () => {
    // The last line never appears in the script text itself.
    const { f, result, stdout, stderr } = await interrupted("'x'.repeat(5000)+['LAST','LINE'].join('-')");
    expect(result.state).toBe('timed_out');
    expect(stdout.tail).toEqual({ offset: 5009 - 1024, encoding: 'utf8', data: `${'x'.repeat(1015)}LAST-LINE`, length: 1024, fromTruncatedStream: false });
    expect(stdout.tail!.offset).toBeGreaterThanOrEqual(prefixEnd(stdout));
    // An empty stream, or one that the prefix covers, has no tail.
    expect(stderr).not.toHaveProperty('tail');
    expect(f.row('run').result_json.excerpts.stdout).toMatchObject({ capturedLength: 5009 });
    for (const [name, stored] of [['history', f.store.allRecords('jobs', 'X')], ['audit', f.c.audit], ['resources', f.c.resourceSnapshot()]] as const) {
      expect(JSON.stringify(stored), name).not.toContain('LAST-LINE');
      expect(JSON.stringify(stored), name).not.toContain('"tail"');
    }
  });

  it('never overlaps the prefix when little is left, and is absent when nothing is', async () => {
    const short = (await interrupted("'y'.repeat(2148)")).stdout;
    expect(short.tail).toMatchObject({ offset: prefixEnd(short), length: 2148 - prefixEnd(short) });
    expect(short.tail!.length).toBeLessThan(TAIL_EXCERPT_DATA_BYTES);
    expect((await interrupted("'z'.repeat(100)")).stdout).not.toHaveProperty('tail');
  });

  it('starts on a codepoint boundary and stays within its JSON-encoded size', async () => {
    const wide = (await interrupted("'旗'.repeat(2000)")).stdout.tail!;
    expect(wide).toMatchObject({ encoding: 'utf8', data: '旗'.repeat(341), length: 1023, offset: 6000 - 1023 });
    const escaped = (await interrupted("'\\n'.repeat(5000)")).stdout.tail!;
    expect(escaped).toMatchObject({ encoding: 'utf8', data: '\n'.repeat(512), length: 512, offset: 5000 - 512 });
    expect(Buffer.byteLength(JSON.stringify(escaped.data)) - 2).toBe(TAIL_EXCERPT_DATA_BYTES);
  });

  it('binary output is the last 768 bytes as 1024 base64 characters', async () => {
    const tail = (await interrupted('Buffer.alloc(5000).map((_, i) => i % 256)')).stdout.tail!;
    expect(tail).toMatchObject({ encoding: 'base64', length: 768, offset: 5000 - 768 });
    expect(tail.data).toHaveLength(1024);
    expect(Buffer.from(tail.data, 'base64')).toEqual(Buffer.alloc(5000).map((_, i) => i % 256).subarray(5000 - 768));
  });

  it('says when the capture limit cut the stream, so that the end shown is not the real one', async () => {
    const { stdout } = await interrupted(`'t'.repeat(${JOB_OUTPUT_LIMIT + 5000})`, { timeout_ms: 3_000 });
    expect(stdout).toMatchObject({ truncated: true, capturedLength: JOB_OUTPUT_LIMIT });
    expect(stdout.tail).toMatchObject({ fromTruncatedStream: true, offset: JOB_OUTPUT_LIMIT - 1024, length: 1024 });
  });

  it('a cancelled job has one too; a job that exits by itself never does', async () => {
    const f = fixture();
    await f.dispatch('s');
    const work = f.job('s', `process.stdout.write('c'.repeat(4000), () => process.stderr.write('up'));${HANG}`, { timeout_ms: 20_000 }, 'run');
    await vi.waitFor(() => expect(f.resource('run')?.job).toBeTypeOf('string'));
    const job = f.resource('run')!.job!;
    await vi.waitFor(async () => expect((await f.exec('s', 'job.read', { job, stream: 'stderr' })).data).not.toBe(''));
    await f.exec('s', 'job.cancel', { job });
    expect(await work).toMatchObject({ state: 'cancelled', excerpts: { stdout: { tail: { length: 1024, offset: 4000 - 1024 } } } });
    const exited = await f.job('s', "process.stdout.write('e'.repeat(4000));process.exitCode = 3");
    expect(exited).toMatchObject({ state: 'exited', exitCode: 3 });
    expect(JSON.stringify(exited)).not.toContain('"tail"');
  });

  it('stripExcerptsTail removes only the tails and copies instead of changing its input', () => {
    const result = { state: 'timed_out', excerpts: { stdout: { data: 'a', tail: { data: 'b' } }, stderr: { data: '' } } };
    expect(stripExcerptsTail(result)).toEqual({ state: 'timed_out', excerpts: { stdout: { data: 'a' }, stderr: { data: '' } } });
    expect(result.excerpts.stdout.tail).toEqual({ data: 'b' });
    for (const other of [null, undefined, 'text', { state: 'running' }, { excerpts: null }]) expect(stripExcerptsTail(other)).toBe(other);
  });
});
