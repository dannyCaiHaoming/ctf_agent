// 引擎啟動前的準備：執行資料位置、部署護欄、材料、資產複製、prefetch 與有效設定。
// 放在一起是因為這段只會成功或 throw，之後的流程只讀取它的結果。
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { applyModelReliabilityToConfig, assertV2ConfigStrict, loadOpenCodeConfig, toV2ServerConfig, type V2Agent, type V2Config, type V2Policy } from '@ctf/opencode-bridge';
import { Blocked } from '../blocked.js';
import { prepareRun, type PreparedChallenge } from '../run-prep.js';
import { MANAGED_TOOLS, ROLES } from '../control-service.js';
import { DEPS_MOUNT, TOOL_INVENTORY_PATH } from '../job-tools.js';
import { prefetchCrates } from '../crate-prefetch.js';
import { prefetchDeps } from '../dep-prefetch.js';
import { effectiveDeployment, type ReleaseProfile } from '../../../cli/src/composition/releaseProfile.js';
import { COORDINATOR, PRODUCT_FORBIDDEN_KEYS, applyStaticAnalystOptIn, assertNoAsk, assertOutputLimitAboveClosureFloor, extractDisabledRoles, isPlainObject, mergeAgentOptions } from './config.js';
import { collectLayer, git, inside, nearest, resolveReal, sha256 } from './files.js';
import { formatToolSummary, inspectToolImage } from './tool-image.js';
import type { LaunchOptions } from './cli.js';

export interface Copy { path: string; sha256: string; source: string }

export interface PreparedLaunch {
  loaded: Awaited<ReturnType<typeof loadOpenCodeConfig>>;
  runDir: string;
  runId: string;
  real: { opencode: string; workspace: string; state: string; evidence: string };
  experienceDbPath: string;
  experienceDbMode: 'shared' | 'isolated' | 'custom';
  secrets: string[];
  callbackToken: string | undefined;
  prepared: PreparedChallenge[];
  configDirectory: string;
  baseConfig: Record<string, unknown>;
  copies: Copy[];
  productRevision: { commit: string; productDirty: boolean };
  productAgents: Set<string>;
  merged: ReturnType<typeof mergeAgentOptions>;
  pluginPackage: string;
  toolImage: Awaited<ReturnType<typeof inspectToolImage>> | undefined;
  toolMounts: Awaited<ReturnType<typeof prefetchDeps>>['mounts'];
  hasDepsMount: boolean;
  config: V2Config;
  effectiveAllowedModels: ReturnType<typeof toV2ServerConfig>['effectiveAllowedModels'];
  runModel: Awaited<ReturnType<typeof loadOpenCodeConfig>>['v2']['model'];
}

export async function prepareLaunch(options: LaunchOptions, profile: ReleaseProfile, rpc: { url: string; token: string }, repoRoot: string): Promise<PreparedLaunch> {
  const productDir = await realpath(resolve(options.product ?? join(repoRoot, 'product')));
  const repoReal = await realpath(repoRoot);
  const mainRepo = git(repoRoot, 'rev-parse', '--git-common-dir');
  const forbiddenRoots = [repoReal, productDir, ...(mainRepo ? [dirname(await realpath(resolve(repoRoot, mainRepo)))] : [])];

  const loaded = await loadOpenCodeConfig(profile.opencode.configPath);

  // 1. Run data location: outside the repository / product, never inside any git work tree; realpath before use.
  const requestedRoot = await resolveReal(options.runsRoot ?? join(homedir(), '.ctf-agent', 'runs'));
  if (forbiddenRoots.some(root => inside(requestedRoot, root)) || git(await nearest(requestedRoot), 'rev-parse', '--show-toplevel')) {
    throw new Blocked('run data root must be outside the repository and product/');
  }
  await mkdir(requestedRoot, { recursive: true });
  const runsRoot = await realpath(requestedRoot);
  const runId = options.runId ?? `run_${randomUUID()}`;
  if (!/^[\w.-]+$/.test(runId)) throw new Blocked('invalid run id');
  const runDir = join(runsRoot, runId);
  const paths = { opencode: join(runDir, 'opencode'), workspace: join(runDir, 'workspace'), state: join(runDir, 'state'), evidence: join(runDir, 'evidence') };

  // 2. OpenCode working directory must be empty or absent, with no .opencode/ at its root.
  if (existsSync(join(paths.opencode, '.opencode'))) throw new Blocked('OpenCode working directory contains .opencode/');
  if (existsSync(paths.opencode) && (await readdir(paths.opencode)).length > 0) throw new Blocked('OpenCode working directory is not empty');
  for (const path of Object.values(paths)) await mkdir(path, { recursive: true });
  const real = Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([k, v]) => [k, await realpath(v)]))) as typeof paths;

  let experienceDbPath: string;
  let experienceDbMode: 'shared' | 'isolated' | 'custom';
  if (options.experienceDb === undefined) {
    experienceDbPath = join(runsRoot, 'experience.sqlite');
    experienceDbMode = 'shared';
  } else {
    const rawExp = options.experienceDb.trim();
    if (!rawExp) throw new Blocked('invalid experience database path');
    if (rawExp === 'isolated') {
      experienceDbPath = join(real.state, 'experience.sqlite');
      experienceDbMode = 'isolated';
    } else {
      const resolvedExp = await resolveReal(rawExp);
      if (forbiddenRoots.some(root => inside(resolvedExp, root)) || git(await nearest(resolvedExp), 'rev-parse', '--show-toplevel')) {
        throw new Blocked('experience database path must be outside the repository and product/');
      }
      await mkdir(dirname(resolvedExp), { recursive: true });
      experienceDbPath = resolvedExp;
      experienceDbMode = 'custom';
    }
  }

  const secrets = [...loaded.secrets, rpc.token];
  const deployment = effectiveDeployment(profile.deployment);
  let callbackToken: string | undefined;

  // 2b. Challenges & deployment guardrails: check before anything is started. A rejection is recorded in evidence/ and rethrown.
  let prepared: PreparedChallenge[];
  try {
    // G §5.5 static HTTP responses: only with an explicit (not defaulted) local-docker mode and an allowed local listener.
    if (profile.budget.allowCallbackHttpStatic === true && (profile.deployment?.mode !== 'local-docker' ||
      deployment.callback?.policy !== 'allowed' || deployment.callback.backend !== 'local-listener')) {
      throw new Blocked('budget.allowCallbackHttpStatic requires an explicit deployment.mode local-docker with an allowed local-listener callback');
    }
    // V12-1 body pacing: same explicit (not defaulted) local-docker requirement.
    if (profile.budget.allowHttpBodyPacing === true && profile.deployment?.mode !== 'local-docker') {
      throw new Blocked('budget.allowHttpBodyPacing requires an explicit deployment.mode local-docker');
    }
    if (deployment.sharedOriginBlocked === true) {
      throw new Blocked('remote-competition blocked: shared platform origin cannot separate management operations');
    }
    if (deployment.teamQuotaEnforced === false) {
      throw new Blocked('remote-competition blocked: competition team hard quota cannot be enforced by in-memory ledger');
    }
    if (deployment.mode === 'remote-competition' && !options.toolImage) {
      throw new Blocked('remote-competition requires an isolated tool-image runner (--tool-image)');
    }
    // Fail closed: model-chosen jobs never fall back to host processes silently.
    if (!options.toolImage && options.allowHostJobs !== true) {
      throw new Blocked('job isolation requires a tool image (--tool-image); pass --allow-host-jobs to run jobs on the host explicitly');
    }
    if (deployment.callback?.policy === 'allowed' && deployment.callback.backend === 'remote-http-oast' && deployment.callback.tokenEnv) {
      const tokenValue = process.env[deployment.callback.tokenEnv];
      if (!tokenValue) throw new Blocked(`missing callback token environment variable: ${deployment.callback.tokenEnv}`);
      callbackToken = tokenValue;
      secrets.push(tokenValue);
    }
    prepared = await prepareRun({ challengesPath: profile.challenges, workspace: real.workspace, evidence: real.evidence, secrets });
  } catch (cause) {
    const reason = String(cause instanceof Error ? cause.message : cause);
    const scrubbed = secrets.reduce((acc, s) => (s ? acc.split(s).join('<redacted>') : acc), reason);
    await writeFile(join(real.evidence, 'run-prep-rejection.json'), JSON.stringify({ reason: scrubbed, at: new Date().toISOString() }, null, 2), { flag: 'wx' });
    throw cause instanceof Blocked ? new Blocked(scrubbed.replace(/^blocked_configuration: /, '')) : cause;
  }

  // 3. Whitelist copy of product assets into <opencode>/config/opencode.
  const configDirectory = join(real.opencode, 'config', 'opencode');
  const targets = new Map<string, string>();
  for (const layer of [productDir, join(productDir, 'opencode')]) {
    for (const item of await collectLayer(layer)) {
      const existing = targets.get(item.target);
      if (existing) throw new Blocked(`shared and specific layers both provide ${item.target}`);
      targets.set(item.target, item.source);
    }
  }
  const baseConfig = JSON.parse(await readFile(join(productDir, 'opencode', 'opencode.json'), 'utf8')) as Record<string, unknown>;
  if (!isPlainObject(baseConfig)) throw new Blocked('product opencode.json must be an object');
  for (const key of PRODUCT_FORBIDDEN_KEYS) {
    if (Object.hasOwn(baseConfig, key)) throw new Blocked(`product opencode.json must not contain runtime field ${key}`);
  }
  // Host-owned v2 sections assembled below; a product copy would be silently replaced, so it refuses instead.
  for (const key of ['skills', 'policies']) {
    if (Object.hasOwn(baseConfig, key)) throw new Blocked(`product opencode.json must not contain host-owned field ${key}`);
  }
  assertNoAsk(baseConfig);
  if (baseConfig.agents !== undefined) baseConfig.agents = applyStaticAnalystOptIn(baseConfig.agents, profile.budget);
  const copies: Copy[] = [];
  for (const [target, source] of [...targets].sort()) {
    const bytes = await readFile(source);
    if (secrets.some(secret => secret && bytes.includes(Buffer.from(secret)))) throw new Blocked(`control credential found in product asset ${target}`);
    const destination = join(configDirectory, target);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
    copies.push({ path: destination, sha256: sha256(bytes), source });
  }
  const productRevision = {
    commit: git(repoRoot, 'rev-parse', 'HEAD') ?? 'unavailable',
    productDirty: (git(repoRoot, 'status', '--porcelain', '--', productDir) ?? '?') !== ''
  };

  // 4. Merge runtime fields and start OpenCode through the managed launcher.
  const productAgents = new Set([...targets.keys()].filter(t => /^agents\/[^/]+\.md$/.test(t)).map(t => basename(t, '.md')));
  const productSkills = [...new Set([...targets.keys()].map(t => /^skills\/([^/]+)\//.exec(t)?.[1]).filter((n): n is string => !!n))].sort();
  // The loader merged `agent`/`agents` (synonym conflicts already refused); only model and request body may be overridden.
  const runtimeAgents = loaded.config.agents !== undefined || loaded.config.agent !== undefined ? loaded.v2.agents : undefined;
  const merged = mergeAgentOptions(runtimeAgents, baseConfig.agents, productAgents, { config: loaded.config, effectiveAllowedModels: loaded.effectiveAllowedModels });
  const pluginPackage = join(repoRoot, 'apps', 'opencode-plugin');
  const toolImage = options.toolImage ? await inspectToolImage(options.toolImage) : undefined;
  if (toolImage) await writeFile(join(real.evidence, 'tool-image.json'), JSON.stringify(toolImage, null, 2), { flag: 'wx' });
  // Design §7: crates & offline web/Java deps prefetched before the run clock starts; failure only skips the mounts.
  const crates = toolImage ? await prefetchCrates({ image: toolImage.id, materials: prepared.map(c => ({ challenge: c.id, dir: c.materialsDir })),
    cacheDir: options.crateCache ?? join(homedir(), '.ctf-agent', 'crate-cache'), stateDir: real.state }) : undefined;
  if (crates) await writeFile(join(real.evidence, 'crate-prefetch.json'), JSON.stringify(crates, null, 2), { flag: 'wx' });
  const deps = toolImage ? await prefetchDeps({ image: toolImage.id, materials: prepared.map(c => ({ challenge: c.id, dir: c.materialsDir })),
    cacheDir: options.depCache ?? join(homedir(), '.ctf-agent', 'dep-cache'), stateDir: real.state,
    ...(options.allowFakeIpProxy ? { allowFakeIpProxy: true } : {}),
    ...(options.depProxy ? { proxyUrl: options.depProxy } : {}),
    ...(options.depTimeoutMs !== undefined ? { runtimeTimeoutMs: options.depTimeoutMs } : {}) }) : undefined;
  const toolMounts = [...(crates?.mounts ?? []), ...(deps?.mounts ?? [])];
  const hasDepsMount = deps?.mounts.some(m => m.target === DEPS_MOUNT || m.target.startsWith(`${DEPS_MOUNT}/`)) ?? false;
  if (deps) {
    await writeFile(join(real.evidence, 'dep-prefetch.json'), JSON.stringify({
      crates: crates ? { result: crates.result, reason: crates.reason, crates: crates.crates, downloaded: crates.downloaded, cacheHits: crates.cacheHits, bytes: crates.bytes, mounts: crates.mounts } : undefined,
      maven: deps.maven,
      runtimes: deps.runtimes,
      mounts: toolMounts,
      errors: deps.errors,
      allowFakeIpProxy: Boolean(options.allowFakeIpProxy),
      depProxyConfigured: Boolean(options.depProxy),
      durationMs: deps.durationMs
    }, null, 2), { flag: 'wx' });
  }
  const toolSummary = toolImage ? formatToolSummary(toolImage.inventory, toolMounts) : undefined;
  // V15: strict v2.5.1 server config. External sections are translated by the loader; plugins, skills and skill policies
  // are host-owned: every skill is denied, then each product CTF skill is allowed (last match wins, as in v2-config).
  const skillPolicies: V2Policy[] = [{ action: 'skill.use', resource: '*', effect: 'deny' },
    ...productSkills.map(name => ({ action: 'skill.use', resource: name, effect: 'allow' as const }))];
  const { agents: _productAgentMap, ...productBase } = baseConfig;
  const built = toV2ServerConfig({ external: loaded.v2, base: productBase,
    agents: (merged.agent ?? baseConfig.agents ?? {}) as Record<string, V2Agent>,
    plugins: [{ package: pluginPackage, options: { controlUrl: rpc.url, controlToken: rpc.token, tools: MANAGED_TOOLS, ...(toolImage ? { toolInventory: TOOL_INVENTORY_PATH, ...(toolSummary ? { toolSummary } : {}) } : {}) } }],
    skills: [join(configDirectory, 'skills')], policies: skillPolicies, defaultAgent: COORDINATOR });
  const config: V2Config = applyModelReliabilityToConfig(built.config, profile.budget);
  assertV2ConfigStrict(config);
  const effectiveAllowedModels = built.effectiveAllowedModels;
  const runModel = loaded.v2.model;
  assertOutputLimitAboveClosureFloor({ config, defaultModel: runModel, agentModels: merged.models, minOutputTokens: profile.budget.contextClosureMinOutputTokens,
    roles: ROLES.filter(role => productAgents.has(role) && !extractDisabledRoles(baseConfig.agents).includes(role) && (role !== 'static-analyst' || profile.budget.allowParallelStaticAnalysis === true)) });
  return { loaded, runDir, runId, real, experienceDbPath, experienceDbMode, secrets, callbackToken, prepared, configDirectory, baseConfig, copies, productRevision,
    productAgents, merged, pluginPackage, toolImage, toolMounts, hasDepsMount, config, effectiveAllowedModels, runModel };
}
