// 命令列參數與 LaunchOptions：launch() 的對外輸入形狀，與 run 流程本身無關。
import { fileURLToPath } from 'node:url';
import type { EngineClient } from '@ctf/pi-bridge';

export const DEFAULT_PROFILE = fileURLToPath(new URL('../../../../config/release-profile.volcano-plan.example.json', import.meta.url));


export interface LaunchOptions {
  profile?: string; runsRoot?: string; runId?: string; product?: string; deadlineMs?: number;
  /** Experience SQLite location: omit for `join(runsRoot, 'experience.sqlite')`, `'isolated'` for `join(runDir, 'state', 'experience.sqlite')`, or a custom path outside the repository and product/. */
  experienceDb?: string;
  /** Run jobs in per-session containers of this tool image (tool image design §4). Required unless `allowHostJobs` is set. */
  toolImage?: string;
  /**
   * Explicit opt-in to run managed jobs directly on the host (no container isolation) when no tool image is given.
   * Without it, a launch with no `toolImage` is refused before anything starts; remote-competition refuses host jobs regardless.
   */
  allowHostJobs?: boolean;
  /** Shared cache of checksum-verified .crate files for the tool image's crate prefetch (design §7). */
  crateCache?: string;
  /** Shared cache of checksum-verified Maven artifacts & allowlisted runtimes (design §7.2). */
  depCache?: string;
  /** Explicit dev opt-in allowing 198.18.0.0/15 TUN fake-IP DNS responses during pre-run prefetch only. */
  allowFakeIpProxy?: boolean;
  /** Explicit HTTP(S) CONNECT proxy URL used only during pre-run dependency prefetch. */
  depProxy?: string;
  /** Override per-runtime total download timeout (ms) during pre-run dependency prefetch. */
  depTimeoutMs?: number;
  /** Test seam: called once after the start message is sent, with the launcher's own engine client. */
  /** Host-only adapters include nonsecret submission limits; absent limits refuse submission. */
  completionJudges?:Readonly<Record<string,import('../completion-tools.js').CompletionJudge>>;
  onStarted?: (context: { client: EngineClient; rootId: string }) => Promise<void>;
  /** V3 §2.1.2 #4: external cancellation. Before start nothing is launched; during startup the engine start is aborted; afterwards the run stops gracefully with `user_cancelled`. */
  signal?: AbortSignal;
}

export function parseLaunchArgs(argv: string[]): LaunchOptions {
  const values: Record<string, string> = {};
  let allowFakeIpProxy: boolean | undefined;
  let allowHostJobs: boolean | undefined;
  for (let i = 0; i < argv.length; ) {
    const key = argv[i]!;
    if (!key.startsWith('--')) throw new Error(`invalid argument ${key}`);
    if (key === '--allow-host-jobs') {
      allowHostJobs = true;
      i += 1;
      continue;
    }
    if (key === '--allow-fake-ip-proxy') {
      const next = argv[i + 1];
      if (next === 'true' || next === 'false') {
        allowFakeIpProxy = next === 'true';
        i += 2;
      } else {
        allowFakeIpProxy = true;
        i += 1;
      }
      continue;
    }
    if (argv[i + 1] === undefined) throw new Error(`invalid argument ${key}`);
    values[key.slice(2)] = argv[i + 1]!;
    i += 2;
  }
  return { profile: values.profile ?? DEFAULT_PROFILE, runsRoot: values['runs-root'], runId: values['run-id'], product: values.product,
    deadlineMs: values['deadline-ms'] ? Number(values['deadline-ms']) : undefined, toolImage: values['tool-image'], crateCache: values['crate-cache'], depCache: values['dep-cache'],
    ...(values['experience-db'] !== undefined ? { experienceDb: values['experience-db'] } : {}),
    ...(values['dep-proxy'] ? { depProxy: values['dep-proxy'] } : {}),
    ...(values['dep-timeout-ms'] !== undefined ? { depTimeoutMs: Number(values['dep-timeout-ms']) } : {}),
    ...(allowFakeIpProxy !== undefined ? { allowFakeIpProxy } : {}),
    ...(allowHostJobs ? { allowHostJobs } : {}) };
}
