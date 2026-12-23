import { expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCRIPT } from './replay-synth.js';
import type { TempCleanup } from './temp-cleanup.js';

/** `post-fix-verify.py check --diagnostics` readers and run-directory writers shared by the eval-diagnostics test files. */

/** Planted in ids and free text of the concurrency runs; no diagnostics output may contain it. */
export const CONCURRENCY_MARK = 'synthetic-v14-marker';
export type Row = Record<string, any>;

export function check(dirs: string[], format: 'json' | 'md', diagnostics: boolean) {
  const r = spawnSync('python3', ['-B', '-I', SCRIPT, 'check', ...dirs, '--format', format, ...(diagnostics ? ['--diagnostics'] : [])], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
export const report = (dir: string, diagnostics = true) => JSON.parse(check([dir], 'json', diagnostics).stdout).runs[0] as Record<string, any>;

export function checkConcurrency(dir: string, format: 'json' | 'md') {
  const r = check([dir], format, true);
  expect([r.status, r.stderr]).toEqual([0, '']);
  return r.stdout;
}
export const section = (dir: string) => {
  const { diagnostics } = JSON.parse(checkConcurrency(dir, 'json')).runs[0];
  expect(JSON.stringify(diagnostics)).not.toContain(CONCURRENCY_MARK);
  return { value: diagnostics.concurrency as Row, quality: diagnostics.quality.concurrency as { status: string; problems: Row } };
};

export function createDiagnosticsRuns(temp: TempCleanup) {
  const tempDir = () => temp.tempDir('eval-diagnostics-');
  /** A completed run directory holding the given audit and progress streams; undefined leaves that file out. */
  function save(audit: unknown, progress: string | undefined, runId: string, closedAt: number) {
    const dir = join(tempDir(), 'run');
    for (const sub of ['state', 'evidence']) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, 'state/run.json'), JSON.stringify({ runId, rootSessionId: 'root', status: 'completed', stopReason: 'completed', budget: {}, timeline: [{ t: 0, event: 'start' }, { t: closedAt, event: 'opencode_closed' }] }));
    writeFileSync(join(dir, 'evidence/completion-results.json'), '[]');
    if (audit !== undefined) writeFileSync(join(dir, 'evidence/control-audit.json'), JSON.stringify(audit));
    if (progress !== undefined) writeFileSync(join(dir, 'progress.jsonl'), progress);
    return dir;
  }
  return { tempDir, save };
}
