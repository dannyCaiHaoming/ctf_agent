import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';

/**
 * Per-test-case cleanup registry for contract tests (V17 §4). Create one per case (e.g. in `beforeEach`) and call
 * `cleanupAll()` in `afterEach`; nothing here is module-level or shared between cases, and nothing here asserts.
 *
 * - `tempDir(prefix)` creates a fresh directory directly under `os.tmpdir()` (no shared temp root) and registers its
 *   recursive removal.
 * - `register(fn)` adds an arbitrary sync or async cleanup step (close a server, restore a mock, kill a process).
 * - `cleanupAll()` runs every registered step in reverse registration order, awaiting each one. A failing step does
 *   not stop the remaining steps; once all have run, the failures are rethrown (the single error as-is, several as
 *   an `AggregateError` in execution order). The registry is emptied before the steps run, so it can be reused and a
 *   second call does not repeat steps.
 */
export type CleanupFn = () => void | Promise<void>;

export interface TempCleanup {
  tempDir(prefix: string): string;
  register(fn: CleanupFn): void;
  cleanupAll(): Promise<void>;
}

const SAFE_PREFIX = /^[A-Za-z0-9._-]+$/;

export function createTempCleanup(): TempCleanup {
  let steps: CleanupFn[] = [];

  const register = (fn: CleanupFn): void => {
    if (typeof fn !== 'function') throw new TypeError('cleanup step must be a function');
    steps.push(fn);
  };

  const tempDir = (prefix: string): string => {
    if (!SAFE_PREFIX.test(prefix) || prefix === '.' || prefix === '..') {
      throw new TypeError(`temp dir prefix must match ${SAFE_PREFIX.source} and not be a dot segment: ${JSON.stringify(prefix)}`);
    }
    const dir = mkdtempSync(join(tmpdir(), prefix));
    register(() => rm(dir, { recursive: true, force: true }));
    return dir;
  };

  const cleanupAll = async (): Promise<void> => {
    const pending = steps;
    steps = [];
    const errors: unknown[] = [];
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      try {
        await pending[i]!();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} of ${pending.length} cleanup steps failed`);
  };

  return { tempDir, register, cleanupAll };
}

/**
 * Registers the per-case `beforeEach`/`afterEach` pair in the calling scope and returns a delegate to the registry of
 * the case that is running; every case still gets a fresh registry, and use outside a running case throws. `before`
 * runs ahead of the cleanup steps; the steps run even if it throws; `after` always runs last (a `finally`), e.g. to
 * restore mocks, timers or environment variables. Errors are rethrown, never swallowed.
 */
export function useTempCleanup(hooks: { before?: CleanupFn; after?: CleanupFn } = {}): TempCleanup {
  let current: TempCleanup | undefined;
  const active = (): TempCleanup => {
    if (!current) throw new Error('useTempCleanup: no test case is running');
    return current;
  };
  beforeEach(() => { current = createTempCleanup(); });
  afterEach(async () => {
    const registry = active();
    const errors: unknown[] = [];
    try { await hooks.before?.(); } catch (error) { errors.push(error); }
    try { await registry.cleanupAll(); } catch (error) { errors.push(error); }
    try { await hooks.after?.(); } catch (error) { errors.push(error); }
    current = undefined;
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} cleanup hooks failed`);
  });
  return { tempDir: prefix => active().tempDir(prefix), register: fn => active().register(fn), cleanupAll: () => active().cleanupAll() };
}
