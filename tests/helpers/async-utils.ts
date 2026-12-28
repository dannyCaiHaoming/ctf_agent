/** Small promise utilities for contract tests; nothing here asserts or holds state between cases. */

/** A promise with its `resolve` / `reject` handles exposed, for gating a step of the code under test. */
export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
