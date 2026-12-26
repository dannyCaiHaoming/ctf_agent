// 引擎啟動前的準備：執行資料位置、部署護欄、材料、資產複製、prefetch 與有效設定。
// 放在一起是因為這段只會成功或 throw，之後的流程只讀取它的結果。
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { applyModelReliability, loadPiConfig, type LoadedPiConfig, type PiRoleDefinition } from '@ctf/pi-bridge';
import { Blocked } from '../blocked.js';
import { prepareRun, type PreparedChallenge } from '../run-prep.js';
import { ROLES, type Role } from '../control-service.js';
import { DEPS_MOUNT } from '../job-tools.js';
import { effectiveModelReliability } from '../model-reliability.js';
import { prefetchCrates } from '../crate-prefetch.js';
import { prefetchDeps } from '../dep-prefetch.js';
import { effectiveDeployment, type ReleaseProfile } from '../../../cli/src/composition/releaseProfile.js';
import { applyStaticAnalystOptIn, assertOutputLimitAboveClosureFloor, extractDisabledRoles } from './config.js';
import { collectLayer, git, inside, nearest, resolveReal, sha256 } from './files.js';
import { parsePiProduct, piConfigDigest, piRoleDefinitions, rolePrompt, roleThinkingLevels, type PiProduct } from './pi-product.js';
import { formatToolSummary, inspectToolImage } from './tool-image.js';
import type { LaunchOptions } from './cli.js';

/** Pi 1.11.0 的預設代理重試次數：release profile 沒有任何可靠性限制時沿用引擎行為。 */
const ENGINE_DEFAULT_RETRIES = 3;

export interface Copy { path: string; sha256: string; source: string }

export interface PreparedLaunch {
  /** 題後學習用的外部 Pi 設定原樣（不套用 release profile 的逾時，不依啟用角色過濾）：只供收尾傳給 learnEpisodes。 */
  learningConfig: LoadedPiConfig;
  runDir: string;
  runId: string;
  real: { engine: string; workspace: string; state: string; evidence: string };
  experienceDbPath: string;
  experienceDbMode: 'shared' | 'isolated' | 'custom';
  secrets: string[];
  callbackToken: string | undefined;
  prepared: PreparedChallenge[];
  configDirectory: string;
  copies: Copy[];
  productRevision: { commit: string; productDirty: boolean };
  /** 產品有角色檔的角色（含停用者）。 */
  productAgents: Set<string>;
  disabledRoles: Role[];
  product: PiProduct;
  /** 受管 Worker 使用的外部設定：已套用 release profile 的逾時，`agents` 只含啟用角色。 */
  piConfig: LoadedPiConfig;
  /** 只含啟用角色的角色定義。 */
  roles: Record<string, PiRoleDefinition>;
  agentsFile: { path: string; content: string } | undefined;
  /** 外部設定的角色覆寫原樣（含停用角色），只供證據：取樣參數與模型引用。 */
  agentOptions: Record<string, Record<string, unknown>>;
  agentModels: Record<string, string>;
  thinkingLevels: Record<string, string>;
  maxRetries: number;
  configSha256: string;
  toolImage: Awaited<ReturnType<typeof inspectToolImage>> | undefined;
  toolSummary: string | undefined;
  toolMounts: Awaited<ReturnType<typeof prefetchDeps>>['mounts'];
  hasDepsMount: boolean;
  runModel: string;
}

export async function prepareLaunch(options: LaunchOptions, profile: ReleaseProfile, rpc: { url: string; token: string }, repoRoot: string): Promise<PreparedLaunch> {
  const productDir = await realpath(resolve(options.product ?? join(repoRoot, 'product')));
  const repoReal = await realpath(repoRoot);
  const mainRepo = git(repoRoot, 'rev-parse', '--git-common-dir');
  const forbiddenRoots = [repoReal, productDir, ...(mainRepo ? [dirname(await realpath(resolve(repoRoot, mainRepo)))] : [])];

  // 求解引擎與題後學習共用的外部 Pi 設定；它引用的秘密一併納入遮蔽。
  const external = await loadPiConfig(profile.pi.configPath);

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
  const paths = { engine: join(runDir, 'engine'), workspace: join(runDir, 'workspace'), state: join(runDir, 'state'), evidence: join(runDir, 'evidence') };

  // 2. The engine working directory (`engine/`) must be empty or absent: nothing placed there beforehand may reach the Worker.
  if (existsSync(paths.engine) && (await readdir(paths.engine)).length > 0) throw new Blocked('engine working directory is not empty');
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

  const secrets = [...external.secrets, rpc.token];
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

  // 3. Whitelist copy of product assets into <engine>/config/pi.
  const configDirectory = join(real.engine, 'config', 'pi');
  const targets = new Map<string, string>();
  for (const layer of [productDir, join(productDir, 'pi')]) {
    for (const item of await collectLayer(layer)) {
      const existing = targets.get(item.target);
      if (existing) throw new Blocked(`shared and specific layers both provide ${item.target}`);
      targets.set(item.target, item.source);
    }
  }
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

  // 4. Product role config and the external model settings of this run.
  const productAgents = new Set([...targets.keys()].filter(t => /^agents\/[^/]+\.md$/.test(t)).map(t => basename(t, '.md')));
  const parsed = parsePiProduct(JSON.parse(await readFile(join(productDir, 'pi', 'pi.json'), 'utf8')), productAgents);
  const product: PiProduct = { ...parsed, roles: applyStaticAnalystOptIn(parsed.roles, profile.budget) as PiProduct['roles'] };
  const disabledRoles = extractDisabledRoles(product.roles);
  const enabledRoles = new Set([...productAgents].filter(name => !product.roles[name]?.disabled));
  // Runtime settings only target product roles; settings of a disabled role are recorded but never handed to the engine.
  const agentOptions: Record<string, Record<string, unknown>> = {};
  const agentModels: Record<string, string> = {};
  for (const [name, settings] of Object.entries(external.agents)) {
    if (!productAgents.has(name)) throw new Blocked(`runtime config agents.${name} is not an agent defined by the product`);
    if (settings.model === undefined && settings.samplingParams === undefined) throw new Blocked(`runtime config agents.${name} sets neither model nor samplingParams`);
    if (settings.samplingParams) agentOptions[name] = { ...settings.samplingParams };
    if (settings.model !== undefined) agentModels[name] = settings.model;
  }
  const piConfig: LoadedPiConfig = { ...external, providers: applyModelReliability(external.providers, profile.budget),
    agents: Object.fromEntries(Object.entries(external.agents).filter(([name]) => enabledRoles.has(name))) };
  const runModel = external.model;
  assertOutputLimitAboveClosureFloor({ config: external.config, defaultModel: runModel, agentModels, minOutputTokens: profile.budget.contextClosureMinOutputTokens,
    roles: ROLES.filter(role => enabledRoles.has(role) && (role !== 'static-analyst' || profile.budget.allowParallelStaticAnalysis === true)) });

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

  const prompts = new Map<string, { prompt: string; mode: string }>();
  for (const name of productAgents) prompts.set(name, rolePrompt(await readFile(targets.get(`agents/${name}.md`)!, 'utf8'), name));
  const roles = piRoleDefinitions(product, prompts, [...productAgents].filter(name => !enabledRoles.has(name)));
  const agentsFile = targets.has('AGENTS.md')
    ? { path: join(configDirectory, 'AGENTS.md'), content: await readFile(join(configDirectory, 'AGENTS.md'), 'utf8') } : undefined;
  const maxRetries = effectiveModelReliability(profile.budget).maxProviderRetries ?? ENGINE_DEFAULT_RETRIES;
  const thinkingLevels = roleThinkingLevels(piConfig, Object.keys(roles));
  const configSha256 = piConfigDigest({ config: piConfig, roles, product, agentsFile: agentsFile?.content, maxRetries });
  return { learningConfig: external, runDir, runId, real, experienceDbPath, experienceDbMode, secrets, callbackToken, prepared, configDirectory, copies, productRevision,
    productAgents, disabledRoles, product, piConfig, roles, agentsFile, agentOptions, agentModels, thinkingLevels, maxRetries, configSha256,
    toolImage, toolSummary, toolMounts, hasDepsMount, runModel };
}
