import { STOP_AND_REPORT_NOTICE } from '../../../apps/launcher/src/run-lifecycle.js';

/**
 * V21 (設計 §5): every Coordinator `stop_and_report` reply carries the fixed notice that the record does not end the run. The reminder tests of
 * r21/r22/r28/V12-3 judge the review warnings only, so they read the reply through this helper; the notice itself has its own tests.
 */
export async function withoutStopNotice<T extends { warnings?: string[] }>(reply: T | Promise<T>): Promise<T> {
  const { warnings, ...rest } = await reply;
  const kept = (warnings ?? []).filter(w => w !== STOP_AND_REPORT_NOTICE);
  return (kept.length ? { ...rest, warnings: kept } : rest) as T;
}
