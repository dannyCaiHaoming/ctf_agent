import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JOB_OUTPUT_LIMIT, JOB_PAGE_BYTES, JobManager, JobRefused, ToolContainers, type JobBinding } from '../../apps/launcher/src/job-tools.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';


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
const HANG = 'setInterval(() => {}, 1000);';

describe('tail preview of an interrupted job', { timeout: 20_000 }, () => {
  beforeEach(jobTree);
  it('a timed-out job shows the end of its output after the prefix', async () => {
    const manager = new JobManager({ jobsRoot }), owner = binding('tail');
    const started = await manager.run(owner, { argv: [process.execPath, '-e', `process.stdout.write('x'.repeat(5000)+['LAST','LINE'].join('-'));${HANG}`], timeout_ms: 1_500 });
    const { state, excerpts } = await manager.waitSettled(owner, started.job) as any;
    expect(state).toBe('timed_out');
    expect(excerpts.stdout.tail).toEqual({ offset: 5009 - 1024, encoding: 'utf8', data: `${'x'.repeat(1015)}LAST-LINE`, length: 1024, fromTruncatedStream: false });
    expect(excerpts.stderr).not.toHaveProperty('tail');
  });
});


describe('job.run probes', { timeout: 25_000 }, () => {
  beforeEach(jobTree);
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');

  it('refuses invalid probes: both argv and probes, empty, too many, duplicate or blank names, bad argv, non-boolean parallel', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-invalid');
    const ok = { name: 'a', argv: ['true'] };
    await expect(manager.run(b, { argv: ['true'], probes: [ok] })).rejects.toMatchObject({ code: 'probes' });
    await expect(manager.run(b, { probes: [] })).rejects.toMatchObject({ code: 'probes' });
    await expect(manager.run(b, { probes: Array.from({ length: 17 }, (_, i) => ({ name: `p${i}`, argv: ['true'] })) })).rejects.toMatchObject({ code: 'probes' });
    await expect(manager.run(b, { probes: [ok, ok] })).rejects.toMatchObject({ code: 'probes' });
    await expect(manager.run(b, { probes: [{ name: '   ', argv: ['true'] }] })).rejects.toMatchObject({ code: 'probes' });
    await expect(manager.run(b, { probes: [{ name: 'a', argv: [] }] })).rejects.toMatchObject({ code: 'argv' });
    await expect(manager.run(b, { probes: [ok], parallel: 'yes' })).rejects.toMatchObject({ code: 'probes' });
  });

  it('runs probes sequentially in one job, writes host markers and returns per-probe summaries', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-run');
    const started = await manager.run(b, { probes: [
      { name: 'a', argv: [process.execPath, '-e', "process.stdout.write('A');process.stderr.write('ea')"] },
      { name: 'b', argv: [process.execPath, '-e', "process.stdout.write('B');process.stderr.write('eb')"] }
    ] });
    const terminal = await manager.waitSettled(b, started.job) as any;
    expect(terminal).toMatchObject({ job: started.job, state: 'exited', exitCode: 0 });
    expect(terminal.probes).toEqual([
      expect.objectContaining({ name: 'a', exitCode: 0, timedOut: false, stdoutBytes: 1, stderrBytes: 2, stdoutSha256: sha('A'), stderrSha256: sha('ea'), stdoutOffset: 0, stderrOffset: 0 }),
      expect.objectContaining({ name: 'b', exitCode: 0, timedOut: false, stdoutBytes: 1, stderrBytes: 2, stdoutSha256: sha('B'), stderrSha256: sha('eb') })
    ]);
    const out = (await readAll(manager, b, started.job, 'stdout')).bytes.toString('utf8');
    const err = (await readAll(manager, b, started.job, 'stderr')).bytes.toString('utf8');
    expect(out).toBe('A\n=== probe a exit=0 ===\nB\n=== probe b exit=0 ===\n');
    expect(err).toBe('ea\n=== probe a exit=0 ===\neb\n=== probe b exit=0 ===\n');
  });

  it('runs probes in parallel (overlapping time), keeps output in probe order and respects the 4-way cap', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-parallel');
    const started = Date.now();
    const started2 = await manager.run(b, { parallel: true, timeout_ms: 5_000, probes: [
      { name: 'a', argv: [process.execPath, '-e', "setTimeout(() => process.stdout.write('A'), 500)"] },
      { name: 'b', argv: [process.execPath, '-e', "setTimeout(() => process.stdout.write('B'), 100)"] }
    ] });
    const terminal = await manager.waitSettled(b, started2.job) as any;
    const elapsed = Date.now() - started;
    expect(terminal.state).toBe('exited');
    expect(terminal.probes.map((p: any) => p.name)).toEqual(['a', 'b']);
    expect(terminal.probes[0].stdoutSha256).toBe(sha('A'));
    expect(terminal.probes[1].stdoutSha256).toBe(sha('B'));
    expect(elapsed).toBeLessThan(900); // sequential would be >= 600ms; parallel ~500ms with order preserved
    const out = (await readAll(manager, b, started2.job, 'stdout')).bytes.toString('utf8');
    expect(out).toBe('A\n=== probe a exit=0 ===\nB\n=== probe b exit=0 ===\n');

    const many = await manager.run(binding('probes-parallel-cap'), { parallel: true, timeout_ms: 5_000,
      probes: Array.from({ length: 6 }, (_, i) => ({ name: `p${i}`, argv: [process.execPath, '-e', 'setTimeout(() => {}, 400)'] })) });
    const manyTerminal = await manager.waitSettled(binding('probes-parallel-cap'), many.job) as any;
    expect(manyTerminal.probes).toHaveLength(6);
  });

  it('single probe stream is raw output without host markers', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-solo');
    const started = await manager.run(b, { probes: [{ name: 'solo', argv: [process.execPath, '-e', "process.stdout.write('raw-output')"] }] });
    const terminal = await manager.waitSettled(b, started.job) as any;
    expect(terminal.probes).toHaveLength(1);
    expect((await readAll(manager, b, started.job, 'stdout')).bytes.toString('utf8')).toBe('raw-output');
  });

  it('container probes use a unique pid key per probe', async () => {
    const base = mkdtempSync(join(root, 'docker-probes-'));
    const fake = join(base, 'docker');
    writeFileSync(fake, `#!/bin/sh\necho "$*" >> "${base}/calls"\ncase "$1" in exec) printf "%s" "$*" ;; esac\nexit 0\n`, { mode: 0o755 });
    const b = binding('probes-docker');
    const containers = new ToolContainers({ image: 'img', prefix: 'ctf-probe', docker: fake });
    const manager = new JobManager({ jobsRoot, containers });
    const started = await manager.run(b, { probes: [{ name: 'a', argv: ['true'] }, { name: 'b', argv: ['true'] }] });
    const terminal = await manager.waitSettled(b, started.job) as any;
    expect(terminal.probes.map((p: any) => p.name)).toEqual(['a', 'b']);
    const calls = readFileSync(join(base, 'calls'), 'utf8');
    expect(calls).toContain('-p0 true');
    expect(calls).toContain('-p1 true');
  });

  it('per-probe timeout does not stop the remaining probes; job state becomes timed_out', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-timeout');
    const started = await manager.run(b, { timeout_ms: 300, probes: [
      { name: 'fast', argv: [process.execPath, '-e', "process.stdout.write('done')"] },
      { name: 'slow', argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] },
      { name: 'after', argv: [process.execPath, '-e', "process.stdout.write('after')"] }
    ] });
    const terminal = await manager.waitSettled(b, started.job) as any;
    expect(terminal.state).toBe('timed_out');
    expect(terminal.probes).toHaveLength(3);
    expect(terminal.probes[0]).toMatchObject({ name: 'fast', exitCode: 0, timedOut: false, stdoutBytes: 4, stdoutSha256: sha('done') });
    expect(terminal.probes[1]).toMatchObject({ name: 'slow', timedOut: true });
    expect(terminal.probes[2]).toMatchObject({ name: 'after', exitCode: 0, timedOut: false, stdoutBytes: 5, stdoutSha256: sha('after') });
  });

  const node = (script: string) => [process.execPath, '-e', script];
  const settle = async (manager: JobManager, b: JobBinding, args: Record<string, unknown>) => {
    const started = await manager.run(b, { wait_ms: 10_000, ...args });
    return await manager.waitSettled(b, started.job) as any;
  };
  const pidFrom = (b: JobBinding, file: string) => Number(readFileSync(join(b.workDir, file), 'utf8'));

  it('a single probe over the capture limit is reported truncated and incomplete', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-truncated');
    const terminal = await settle(manager, b, { wait_ms: 20_000, probes: [{ name: 'big', argv: node('process.stdout.write(Buffer.alloc(1153434, 97))') }] });
    expect(terminal).toMatchObject({ state: 'exited', exitCode: 0 });
    expect(terminal.excerpts.stdout).toMatchObject({ truncated: true, capturedLength: JOB_OUTPUT_LIMIT });
    expect(manager.terminalStreams(b, terminal.job)).toMatchObject({ stdout: { bytes: JOB_OUTPUT_LIMIT, truncated: true, complete: false }, stderr: { truncated: false, complete: true } });
    expect(manager.outputSnapshot(b, terminal.job, 'stdout').complete).toBe(false);
  });

  it('a probe that could not start does not hide another probe whose pipes never reach EOF', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-held-pipe');
    temp.register(() => { try { process.kill(pidFrom(b, 'held.pid'), 'SIGKILL'); } catch { /* 已結束 */ } });
    // 子行程脫離行程組（寫出 pid 代表 setsid 已生效）後仍持有 stdout／stderr。
    const held = "setsid sh -c 'echo $$ > held.tmp && mv held.tmp held.pid; exec sleep 5' & while [ ! -f held.pid ]; do sleep 0.02; done; echo held";
    const terminal = await settle(manager, b, { probes: [{ name: 'missing', argv: ['ctf-probe-no-such-program'] }, { name: 'held', argv: ['sh', '-c', held] }] });
    expect(terminal).toMatchObject({ state: 'failed_to_start', reapIncomplete: false });
    expect(terminal.probes[1]).toMatchObject({ name: 'held', exitCode: 0, timedOut: false, stdoutBytes: 5 });
    expect(manager.terminalStreams(b, terminal.job)).toMatchObject({ stdout: { truncated: false, complete: false }, stderr: { complete: false } });
    expect(manager.outputSnapshot(b, terminal.job, 'stdout').complete).toBe(false);
  });

  it('reaps a background child left by a successful probe instead of waiting for the timeout', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-orphan'), at = Date.now();
    const terminal = await settle(manager, b, { timeout_ms: 20_000, probes: [{ name: 'bg', argv: ['sh', '-c', 'sleep 30 & echo $! > bg.pid; echo hi'] }] });
    expect(Date.now() - at).toBeLessThan(5_000);
    expect(terminal).toMatchObject({ state: 'exited', exitCode: 0, reapIncomplete: false });
    expect(terminal.probes[0]).toMatchObject({ exitCode: 0, timedOut: false, stdoutBytes: 3 });
    expect(await waitGone(pidFrom(b, 'bg.pid'))).toBe(true);
    expect(manager.terminalStreams(b, terminal.job)).toMatchObject({ stdout: { complete: true }, stderr: { complete: true } });
  });

  it('adds bounded per-probe previews only for multiple probes, and offsets work as read cursors', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-excerpts');
    const terminal = await settle(manager, b, { probes: [
      { name: 'boundary', argv: node("process.stdout.write('a'.repeat(511) + '中尾')") },
      { name: 'binary', argv: node("process.stdout.write(Buffer.alloc(2000, 255));process.stderr.write('warn')") },
      { name: 'quiet', argv: ['true'] }
    ] });
    expect(terminal.probes[0].stdoutExcerpt).toEqual({ encoding: 'utf8', data: 'a'.repeat(511), previewOmitted: true });
    expect(terminal.probes[0]).not.toHaveProperty('stderrExcerpt');
    expect(terminal.probes[1].stdoutExcerpt).toEqual({ encoding: 'base64', data: Buffer.alloc(384, 255).toString('base64'), previewOmitted: true });
    expect(terminal.probes[1].stderrExcerpt).toEqual({ encoding: 'utf8', data: 'warn', previewOmitted: false });
    expect(terminal.probes[2]).not.toHaveProperty('stdoutExcerpt');
    expect(terminal.probes[2]).not.toHaveProperty('stderrExcerpt');
    const page = manager.read(b, { job: terminal.job, stream: 'stderr', cursor: String(terminal.probes[1].stderrOffset) });
    expect(Buffer.from(page.data, 'base64').toString('utf8').startsWith('warn\n=== probe binary exit=0 ===\n')).toBe(true);

    const solo = await settle(manager, binding('probes-excerpts-solo'), { probes: [{ name: 'solo', argv: node("process.stdout.write('only')") }] });
    expect(solo.probes[0]).not.toHaveProperty('stdoutExcerpt');
    expect(solo.excerpts.stdout.data).toBe('only');
  });

  it('job exitCode and signal come from the last started probe in input order, whatever finishes first', async () => {
    const manager = new JobManager({ jobsRoot });
    const run = (session: string, probes: { name: string; argv: string[] }[], timeout_ms = 20_000) =>
      settle(manager, binding(session), { parallel: true, timeout_ms, probes });
    const sh = (name: string, script: string) => ({ name, argv: ['sh', '-c', script] });
    expect(await run('order-exit', [sh('a', 'sleep 0.3; exit 3'), sh('b', 'exit 5')])).toMatchObject({ exitCode: 5, signal: null });
    expect(await run('order-signal', [sh('a', 'sleep 0.3'), sh('b', 'kill -TERM $$')])).toMatchObject({ state: 'exited', exitCode: null, signal: 'SIGTERM' });
    expect(await run('order-timeout', [sh('a', 'true'), { name: 'b', argv: ['sleep', '30'] }], 500)).toMatchObject({ state: 'timed_out', exitCode: null, signal: 'SIGTERM' });
    expect(await run('order-missing', [sh('a', 'exit 2'), { name: 'b', argv: ['ctf-probe-no-such-program'] }])).toMatchObject({ state: 'failed_to_start', exitCode: 2, signal: null });
  });

  it('beforeStart runs once after every check, before anything is created; refusals never call it', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('before-start'), dir = join(jobsRoot, b.sessionId);
    const ok = { name: 'a', argv: ['true'] };
    let calls = 0;
    const operation = (beforeStart: () => void) => ({ signal: new AbortController().signal, deadline: Date.now() + 60_000, onRegistered: () => {}, beforeStart });
    const counting = operation(() => { calls++; });
    await expect(manager.run(b, { probes: [] }, counting)).rejects.toMatchObject({ code: 'probes' });
    await expect(manager.run(b, { probes: [{ name: 'a', argv: [] }] }, counting)).rejects.toMatchObject({ code: 'argv' });
    await expect(manager.run(b, { argv: [] }, counting)).rejects.toMatchObject({ code: 'argv' });
    await expect(manager.run({ ...b, workDir: join(root, 'absent') }, { probes: [ok] }, counting)).rejects.toMatchObject({ code: 'workdir' });
    const base = mkdtempSync(join(root, 'docker-refuse-')), fake = join(base, 'docker');
    writeFileSync(fake, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const refusing = new JobManager({ jobsRoot, containers: new ToolContainers({ image: 'img', prefix: 'ctf-refuse', docker: fake }) });
    await expect(refusing.run(b, { probes: [ok] }, counting)).rejects.toMatchObject({ code: 'tool container' });
    await manager.run(b, { argv: ['sleep', '30'], wait_ms: 0 });
    await manager.run(b, { argv: ['sleep', '30'], wait_ms: 0 });
    for (const args of [{ probes: [ok] }, { argv: ['true'] }]) await expect(manager.run(b, args, counting)).rejects.toMatchObject({ code: 'session job limit' });
    expect(calls).toBe(0);
    await manager.cancelAll();

    const entries = () => readdirSync(dir).length;
    for (const args of [{ probes: [ok] }, { argv: ['true'] }]) {
      const before = entries(), seen: number[] = [];
      await expect(manager.run(b, args, operation(() => { throw new Error('not admitted'); }))).rejects.toThrow('not admitted');
      expect(entries()).toBe(before);
      const started = await manager.run(b, args, operation(() => { seen.push(entries()); }));
      await manager.waitSettled(b, started.job);
      expect([seen, entries()]).toEqual([[before], before + 1]);
    }
    expect(manager.running()).toEqual([]);
  });

  it('an unexpected reap error settles the job as incomplete and still ends the process group', async () => {
    const manager = new JobManager({ jobsRoot }), b = binding('probes-reap-error');
    vi.spyOn(JobManager.prototype as unknown as { killHostProbe: () => Promise<boolean> }, 'killHostProbe').mockRejectedValueOnce(new Error('synthetic reap failure'));
    const terminal = await settle(manager, b, { probes: [{ name: 'bg', argv: ['sh', '-c', 'sleep 30 & echo $! > bg.pid; echo x'] }] });
    expect(terminal).toMatchObject({ state: 'failed_to_start', reapIncomplete: false });
    expect(manager.terminalStreams(b, terminal.job)).toMatchObject({ stdout: { complete: false }, stderr: { complete: false } });
    expect(await waitGone(pidFrom(b, 'bg.pid'))).toBe(true);
  });

  /**
   * 模擬 docker 的 pid 檔狀態：`run` 只回成功；`exec` 在本機以 /bin/sh 執行真正的 prologue 與收尾指令，
   * 只把 /tmp/ctf-jobs 改寫到本案例目錄。行程群組、pid 檔與缺指令標記的行為因此與容器內一致。
   */
  function statefulDocker() {
    const base = mkdtempSync(join(root, 'docker-state-')), state = join(base, 'ctf-jobs'), fake = join(base, 'docker');
    writeFileSync(fake, `#!/bin/sh
swap() { printf '%s' "$1" | sed 's#/tmp/ctf-jobs#${state}#g'; }
[ "$1" = exec ] || exit 0
shift
if [ "$1" = -w ]; then
  cd "$2" || exit 125
  shift 3
  i=0; n=$#; prev=
  while [ "$i" -lt "$n" ]; do
    arg=$1; shift
    if [ "$prev" = -c ]; then arg=$(swap "$arg"); prev=; else prev=$arg; fi
    set -- "$@" "$arg"
    i=$((i + 1))
  done
  exec "$@"
fi
shift
exec /bin/sh -c "$(swap "$3")"
`, { mode: 0o755 });
    const containers = new ToolContainers({ image: 'img', prefix: 'ctf-state', docker: fake });
    return { manager: new JobManager({ jobsRoot, containers }), state };
  }

  it('in a container, a missing program fails to start, leftover members are reaped and pid files are removed', async () => {
    const { manager, state } = statefulDocker(), b = binding('probes-container-state');
    const terminal = await settle(manager, b, { probes: [
      { name: 'missing', argv: ['ctf-probe-no-such-program'] },
      { name: 'exits-127', argv: ['sh', '-c', 'exit 127'] },
      { name: 'orphan', argv: ['sh', '-c', 'sleep 30 & echo $! > orphan.pid; echo done'] },
      // 忽略 TERM 的殘留成員：client 結束後仍要看得見群組並升級到 KILL。
      { name: 'stubborn', argv: ['sh', '-c', 'trap "" TERM; sleep 30 & echo $! > stubborn.pid'] }
    ] });
    expect(terminal).toMatchObject({ state: 'failed_to_start', exitCode: 0, reapIncomplete: false });
    expect(terminal.probes[0]).toMatchObject({ name: 'missing', failedToStart: true, exitCode: null, timedOut: false });
    expect(terminal.probes[1]).toMatchObject({ name: 'exits-127', exitCode: 127 });
    expect(terminal.probes[1]).not.toHaveProperty('failedToStart');
    expect(terminal.probes.slice(2).map((p: any) => [p.exitCode, p.timedOut])).toEqual([[0, false], [0, false]]);
    for (const file of ['orphan.pid', 'stubborn.pid']) expect(await waitGone(pidFrom(b, file)), file).toBe(true);
    expect(readdirSync(state)).toEqual([]);
    expect(manager.terminalStreams(b, terminal.job)).toMatchObject({ stdout: { complete: true }, stderr: { complete: true } });
  });

  it('in a container, a timed-out probe is killed and leaves no pid file', async () => {
    const { manager, state } = statefulDocker(), b = binding('probes-container-timeout');
    const terminal = await settle(manager, b, { timeout_ms: 1_000, probes: [{ name: 'slow', argv: ['sh', '-c', 'sleep 30 & echo $! > slow.pid; wait'] }] });
    expect(terminal).toMatchObject({ state: 'timed_out', reapIncomplete: false });
    expect(terminal.probes[0]).toMatchObject({ timedOut: true });
    expect(await waitGone(pidFrom(b, 'slow.pid'))).toBe(true);
    expect(readdirSync(state)).toEqual([]);
  });
});
