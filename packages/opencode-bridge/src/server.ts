import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { safeEnvironment } from '@ctf/policy';
import { assertV2ConfigStrict, type V2Config } from './v2-config.js';
import { createV2Client, type RawOpenCodeClient } from './v2-client.js';

export {
  PROVIDER_TIMER_MAX_MS, ALLOWED_ADAPTERS, applyModelReliabilityToConfig, loadOpenCodeConfig, type ModelReliabilityTimeouts
} from './v2-config.js';

export const OPENCODE_RUNTIME_VERSION = '2.5.1';
export const PLUGIN_ID = 'ctf-agent-host-foundation';
export const PLUGIN_READY_BUDGET_MS = 5_000;
const READY_PATTERN = /(?:^|\n)(?:opencode )?server listening on (http:\/\/127\.0\.0\.1:\d+)/;

/** `opencode --version` prints `opencode v2.5.1` (or a bare `2.5.1`/`v2.5.1`); anything else is no version. */
export function parseOpenCodeVersion(stdout: string): string | undefined {
  const match = /^(?:opencode\s+)?v?(\d+\.\d+\.\d+)$/.exec(stdout.trim());
  return match?.[1];
}

/** Fixed, already-redacted startup failure classes; engine output never reaches the message. */
export class OpenCodeStartupError extends Error {
  constructor(readonly kind: 'plugin_failed' | 'plugin_not_ready' | 'plugin_check_failed') {
    super(`blocked_configuration: OpenCode plugin ${kind === 'plugin_failed' ? 'failed to load' : kind === 'plugin_not_ready' ? 'did not become ready' : 'state could not be verified'}`);
    this.name = 'OpenCodeStartupError';
  }
}

const normalizePath = async (path: string) => { const absolute = resolve(path); try { return await realpath(absolute); } catch { return absolute; } };

/** Local plugin paths the config loads; the readiness gate waits for every one of them. */
export function localPluginPaths(config: V2Config): string[] {
  const paths: string[] = [];
  for (const entry of config.plugins ?? []) {
    const target = typeof entry === 'string' ? entry : entry.package;
    if (target.startsWith('/') || target.startsWith('.') || target.startsWith('file:')) paths.push(target.replace(/^file:\/\//, ''));
  }
  return paths;
}

/**
 * SF-01 readiness gate: polls `plugin.list` for the run directory inside one shared budget (polling and every
 * request signal). Each expected local path must be listed as `source.type === 'local'` with `state.status === 'active'`;
 * the host plugin must also report `id === 'ctf-agent-host-foundation'`. A matching `failed` entry (also one matched by
 * path only, with no id) or the budget running out refuses.
 */
export async function waitForPluginsReady(raw: RawOpenCodeClient, input: { directory: string; expectedPaths: string[]; budgetMs?: number; signal?: AbortSignal }): Promise<void> {
  if (!input.expectedPaths.length) return;
  const deadline = AbortSignal.timeout(input.budgetMs ?? PLUGIN_READY_BUDGET_MS);
  const signal = input.signal ? AbortSignal.any([deadline, input.signal]) : deadline;
  const expected = await Promise.all(input.expectedPaths.map(normalizePath));
  while (true) {
    if (signal.aborted) { input.signal?.throwIfAborted(); throw new OpenCodeStartupError('plugin_not_ready'); }
    let listed: Awaited<ReturnType<RawOpenCodeClient['plugin']['list']>>;
    try { listed = await raw.plugin.list({ location: { directory: input.directory } }, { signal }); }
    catch {
      if (signal.aborted) { input.signal?.throwIfAborted(); throw new OpenCodeStartupError('plugin_not_ready'); }
      throw new OpenCodeStartupError('plugin_check_failed');
    }
    if (!listed || !Array.isArray(listed.data)) throw new OpenCodeStartupError('plugin_check_failed');
    const local = await Promise.all(listed.data.map(async plugin => ({ plugin,
      path: plugin.source?.type === 'local' && typeof plugin.source.path === 'string' ? await normalizePath(plugin.source.path) : undefined })));
    let ready = true;
    for (const path of expected) {
      const matches = local.filter(entry => entry.path === path);
      if (matches.some(entry => entry.plugin.state?.status === 'failed')) throw new OpenCodeStartupError('plugin_failed');
      const host = matches.filter(entry => entry.plugin.id === PLUGIN_ID);
      if (!host.length || !host.every(entry => entry.plugin.state?.status === 'active')) ready = false;
    }
    if (local.some(entry => entry.plugin.id === PLUGIN_ID && entry.plugin.state?.status === 'failed')) throw new OpenCodeStartupError('plugin_failed');
    if (ready) return;
    await new Promise<void>(done => { const timer = setTimeout(done, 100); signal.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true }); });
  }
}

/** Public `opencode serve` + the v2 host client, with per-run config and no workspace config loading. */
export async function startManagedOpenCode(input: {
  directory: string; config: V2Config; environment: Record<string, string>; binaryPath?: string; signal: AbortSignal;
  /**
   * Local plugin directories that must report ready before the engine is used. Defaults to every local entry of
   * `config.plugins`; an explicit list must be a subset of those entries. Empty only when the config loads none.
   */
  expectedPluginPaths?: string[];
  pluginReadyBudgetMs?: number;
}) {
  assertV2ConfigStrict(input.config);
  const configured = localPluginPaths(input.config);
  const expectedPaths = input.expectedPluginPaths ?? configured;
  if (input.expectedPluginPaths) {
    const configuredReal = await Promise.all(configured.map(normalizePath));
    for (const path of input.expectedPluginPaths) if (!configuredReal.includes(await normalizePath(path))) throw new Error('blocked_configuration: expected plugin is not configured');
  }
  if (configured.length && !expectedPaths.length) throw new Error('blocked_configuration: configured local plugins must be checked for readiness');
  await mkdir(input.directory, { recursive: true });
  const configDirectory = join(input.directory, 'config', 'opencode');
  await mkdir(configDirectory, { recursive: true });
  const binary = input.binaryPath ?? 'opencode';
  const password = randomBytes(32).toString('hex');
  const env: Record<string, string> = {
    ...safeEnvironment(), ...input.environment, HOME: input.directory,
    XDG_CONFIG_HOME: join(input.directory, 'config'), XDG_DATA_HOME: join(input.directory, 'data'),
    XDG_STATE_HOME: join(input.directory, 'state'), XDG_CACHE_HOME: join(input.directory, 'cache'),
    OPENCODE_CONFIG_DIR: configDirectory, OPENCODE_CONFIG_CONTENT: JSON.stringify(input.config),
    npm_config_offline: 'true', NPM_CONFIG_OFFLINE: 'true', npm_config_ignore_scripts: 'true',
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true', OPENCODE_DISABLE_CLAUDE_CODE: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true', OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_FILEWATCHER: 'true'
  };
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) if (process.env[name]) env[name] = process.env[name]!;
  const printed = (await promisify(execFile)(binary, ['--version'], { env, timeout: 10000 })).stdout.trim();
  const version = parseOpenCodeVersion(printed);
  if (version !== OPENCODE_RUNTIME_VERSION) throw new Error(`blocked_configuration: OpenCode ${OPENCODE_RUNTIME_VERSION} required; found ${version ?? 'unrecognized version'}`);
  input.signal.throwIfAborted();
  const child = spawn(binary, ['serve', '--hostname=127.0.0.1', '--port=0', '--log-level=error'], {
    cwd: input.directory, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true
  });
  const exited = new Promise<void>(done => child.once('close', () => done()));
  const kill = (signal: NodeJS.Signals) => {
    if (child.pid) try { process.kill(-child.pid, signal); } catch { /* already stopped */ }
  };
  const abort = () => kill('SIGTERM');
  input.signal.addEventListener('abort', abort, { once: true });
  try {
    const url = await new Promise<string>((done, reject) => {
      let stdout = '';
      const timeout = setTimeout(() => reject(new Error('OpenCode server startup timed out')), 15000);
      const finish = (error?: Error, value?: string) => { clearTimeout(timeout); error ? reject(error) : done(value!); };
      child.once('error', () => finish(new Error('OpenCode server could not start')));
      child.once('exit', code => finish(new Error(`OpenCode server exited during startup (${code})`)));
      child.stderr.on('data', () => undefined); // Never include potentially sensitive engine logs in artifacts/errors.
      child.stdout.on('data', chunk => {
        stdout = (stdout + String(chunk)).slice(-4096);
        const match = READY_PATTERN.exec(stdout);
        if (match) finish(undefined, match[1]);
      });
    });
    const client = createV2Client({ baseUrl: url, password, directory: input.directory });
    await waitForPluginsReady(client.raw, { directory: input.directory, expectedPaths, ...(input.pluginReadyBudgetMs !== undefined ? { budgetMs: input.pluginReadyBudgetMs } : {}), signal: input.signal });
    return { client, version, async close() {
      input.signal.removeEventListener('abort', abort);
      kill('SIGTERM');
      const timeout = setTimeout(() => kill('SIGKILL'), 1500);
      try { await exited; } finally { clearTimeout(timeout); }
    } };
  } catch (error) {
    input.signal.removeEventListener('abort', abort); kill('SIGKILL'); await exited; throw error;
  }
}
