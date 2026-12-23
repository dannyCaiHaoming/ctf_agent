// Helpers common to capability-v2-check.mts and capability-v3-l3-tasks.mts: identical behaviour in both, no suite-specific policy.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export const DEFAULT_IMAGE = 'ctf-tool-image:dev';
export const CONTAINER_PYTHON = '/opt/ctf-venv/bin/python3';

export const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export function egcd(a: bigint, b: bigint): { g: bigint; x: bigint; y: bigint } {
  let [x0, y0, x1, y1] = [1n, 0n, 0n, 1n];
  while (b !== 0n) {
    const q = a / b;
    [a, b] = [b, a - q * b];
    [x0, x1] = [x1, x0 - q * x1];
    [y0, y1] = [y1, y0 - q * y1];
  }
  return { g: a, x: x0, y: y0 };
}

export interface DockerResult { code: number | null; stdout: string; stderr: string; error?: string; timedOut: boolean }

/** Runs `docker <args>`; on timeout removes the container `name` and kills the client. Never rejects; the caller judges the result. */
export function runDocker(args: readonly string[], name: string, timeoutMs: number): Promise<DockerResult> {
  return new Promise(done => {
    let stdout = '', stderr = '', timedOut = false, settled = false;
    const finish = (r: { code: number | null; error?: string }) => { if (!settled) { settled = true; clearTimeout(timer); done({ ...r, stdout, stderr, timedOut }); } };
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { timedOut = true; spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => { stdout += b.toString('utf8'); });
    child.stderr.on('data', (b: Buffer) => { stderr += b.toString('utf8'); });
    child.on('error', err => finish({ code: null, error: err.message }));
    child.on('close', code => finish({ code }));
  });
}
