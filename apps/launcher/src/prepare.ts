/**
 * run 開始前的準備：資料位置、部署護欄、唯讀共用資產、排他目錄、單題材料固定、依賴預取與工具摘要。
 * 全部成功才開始計時；任何一項不符就拒絕啟動，原因寫入該 run 的 evidence/run-prep-rejection.json。
 * 單題入口與批次共用同一套步驟：共用的只有唯讀資產，目錄、工作區、可寫快取與掛載都各題一份。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrefetchRunLimits } from './allocation.js';
import { Blocked } from './blocked.js';
import { loadChallengeIndex, parseChallengeEntry, validateChallengeFiles, type ChallengeEntry, type ChallengeIndex } from './challenges.js';
import { prefetchCrates, type Mount } from './crate-prefetch.js';
import { prefetchDeps } from './dep-prefetch.js';
import { git, inside, nearest, resolveReal } from './files.js';
import { assertHostJobsAllowed, resolveHostEnvironment, type HostEnvironment } from './host-env.js';
import { DEPS_MOUNT } from './job-tools.js';
import type { LaunchOptions } from './launch.js';
import { formatModelRef, loadPiConfig, resolveBranchModel, supportsThinkingLevel, type LoadedPiConfig } from './pi-config.js';
import { effectiveDeployment, loadReleaseProfile, type DeploymentSettings, type ReleaseProfile } from './profile.js';
import { prepareRun, type PreparedChallenge } from './run-prep.js';
import { validateSkillRouteRules } from './skill-routing.js';
import { listSkills, parseFrontmatter, skillIndex } from './skills.js';
import { formatToolSummary, inspectToolImage } from './tool-image.js';
import { createRedactor } from './trace.js';

export interface PreparedRun {
  runId: string; runDir: string; engineDir: string; evidenceDir: string; stateDir: string;
  /** 單題入口可為跨 run 經驗檔；批次固定在本 run 內。 */
  experiencePath: string;
  secrets: string[]; callbackToken?: string; pi: LoadedPiConfig; deployment: DeploymentSettings; challenge: PreparedChallenge;
  /** `branch` 只在啟用分支時載入。 */
  prompts: { solver: string; branch?: string; verifier: string }; skillRoot: string;
  toolImage?: { image: string; id: string; summary?: string; mounts: Mount[]; env?: Record<string, string> };
  hostEnv: HostEnvironment;
  revision: { commit: string; dirty: boolean };
}

/** 一次啟動只載入一次、各題唯讀取用的資產。 */
export interface SharedReadOnlyAssets {
  readonly productDir: string;
  readonly runsRoot: string;
  readonly pi: LoadedPiConfig;
  readonly secrets: readonly string[];
  readonly callbackToken?: string;
  readonly deployment: Readonly<DeploymentSettings>;
  readonly prompts: Readonly<{ solver: string; verifier: string; branch?: string }>;
  readonly skillRoot: string;
  readonly hostEnv: HostEnvironment;
  readonly revision: Readonly<{ commit: string; dirty: boolean }>;
  readonly image?: Readonly<Awaited<ReturnType<typeof inspectToolImage>>>;
}

export interface RunDirectories { runDir: string; engineDir: string; workspaceDir: string; stateDir: string; evidenceDir: string }

export class RunDirectoryConflict extends Blocked {
  constructor() { super('run directory already exists'); }
}

/** 準備期間收到取消：不是設定拒絕，不寫拒絕證據。 */
export class PreparationCancelled extends Error {
  constructor(readonly runDir: string) { super('preparation cancelled'); }
}

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** 編譯後的檔案在 dist/ 下，往上找到含 package.json 的倉庫根。 */
export const repoRoot = existsSync(join(REPO, 'package.json')) ? REPO : dirname(REPO);

async function outsideRepositories(path: string, productDir: string, what: string): Promise<string> {
  const real = await resolveReal(path), common = git(repoRoot, 'rev-parse', '--git-common-dir');
  const forbidden = [await realpath(repoRoot), productDir, ...(common ? [dirname(await realpath(resolve(repoRoot, common)))] : [])];
  if (forbidden.some(root => inside(real, root)) || git(await nearest(real), 'rev-parse', '--show-toplevel')) throw new Blocked(`${what} must be outside the repository and product/`);
  return real;
}

/** 部署範圍不明確或缺少隔離時一律不啟動。 */
export function assertDeployment(profile: ReleaseProfile, deployment: DeploymentSettings, options: Pick<LaunchOptions, 'toolImage' | 'allowHostJobs'>, hostEnv?: HostEnvironment): void {
  const { budget } = profile, explicit = profile.deployment?.mode, { callback } = deployment;
  if (hostEnv) assertHostJobsAllowed(hostEnv, options.allowHostJobs);
  if (budget.allowCallbackHttpStatic && (explicit !== 'local-docker' || callback?.policy !== 'allowed' || callback.backend !== 'local-listener')) {
    throw new Blocked('budget.allowCallbackHttpStatic requires an explicit deployment.mode local-docker with an allowed local-listener callback');
  }
  if (budget.allowHttpBodyPacing && explicit !== 'local-docker') throw new Blocked('budget.allowHttpBodyPacing requires an explicit deployment.mode local-docker');
  if (deployment.sharedOriginBlocked === true) throw new Blocked('remote-competition blocked: shared platform origin cannot separate management operations');
  if (deployment.teamQuotaEnforced === false) throw new Blocked('remote-competition blocked: the team quota cannot be enforced by this process');
  if (deployment.mode === 'remote-competition' && !options.toolImage) throw new Blocked('remote-competition requires an isolated tool-image runner (--tool-image)');
  if (!options.toolImage && options.allowHostJobs !== true) throw new Blocked('job isolation requires a tool image (--tool-image); pass --allow-host-jobs to run jobs on the host explicitly');
}

/** 只有遠端 callback 需要憑證；值只從環境變數取得。 */
function readCallbackToken(deployment: DeploymentSettings): string | undefined {
  const tokenEnv = deployment.callback?.policy === 'allowed' && deployment.callback.backend === 'remote-http-oast' ? deployment.callback.tokenEnv : undefined;
  if (!tokenEnv) return undefined;
  const token = process.env[tokenEnv];
  if (!token) throw new Blocked(`missing callback token environment variable: ${tokenEnv}`);
  return token;
}

/** 代表「設定指到的路徑不能用」的系統錯誤碼；其他錯誤碼是執行期 I/O 問題。 */
const PATH_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG']);

/**
 * 設定檔與產品資產的載入失敗轉成設定拒絕，原因只取不含值與路徑的部分；不屬於設定問題的原樣交回，CLI 只給固定分類。
 */
function refusal(error: unknown, what: string): unknown {
  // JSON 語法錯誤的原訊息帶檔案片段，不回顯。
  if (error instanceof SyntaxError) return new Blocked(`${what} is not valid JSON`);
  if (!(error instanceof Error)) return error;
  // 系統錯誤的原訊息帶絕對路徑，只取錯誤碼。
  const { code } = error as NodeJS.ErrnoException;
  if (code === 'ENOENT') return new Blocked(`${what} does not exist`);
  if (code !== undefined) return PATH_ERRORS.has(code) ? new Blocked(`${what} cannot be read: ${code}`) : error;
  // 本倉載入器的驗證一律丟普通 Error（欄位路徑、`blocked_external_input`）；子類別是 `Blocked` 或程式錯誤。
  return error.constructor === Error ? new Blocked(error.message) : error;
}

const refuse = (what: string) => (error: unknown): never => { throw refusal(error, what); };

export function loadProfile(path = join(repoRoot, 'config', 'release-profile.example.json')): Promise<ReleaseProfile> {
  return loadReleaseProfile(path).catch(refuse('release profile'));
}

export function loadProfileChallenges(profile: ReleaseProfile): Promise<ChallengeIndex> {
  if (!profile.challenges) return Promise.reject(new Blocked('release profile has no challenges field'));
  return loadChallengeIndex(profile.challenges);
}

async function loadPrompts(productDir: string, secrets: readonly string[], branches: boolean) {
  const read = async (file: string) => {
    const text = await readFile(join(productDir, file), 'utf8').catch(() => { throw new Blocked(`product asset missing: ${file}`); });
    if (secrets.some(s => text.includes(s))) throw new Blocked(`control credential found in product asset ${file}`);
    return text;
  };
  const skillRoot = join(productDir, 'skills'), skills = await listSkills(skillRoot).catch(refuse('product skill file'));
  for (const skill of skills) for (const file of ['SKILL.md', ...skill.references]) {
    const text = await read(join('skills', skill.name, file));
    skill.fileBytes = { ...skill.fileBytes, [file]: Buffer.byteLength(text) };
  }
  try { validateSkillRouteRules(skills); } catch (error) { refuse('product skill file')(error); }
  const shared = await read('AGENTS.md'), role = async (name: string) => { const text = await read(`agents/${name}.md`); return parseFrontmatter(text)?.body ?? text; };
  const skillSection = `# 可用 Skill\n\n以 \`skill\` 工具讀取。\n\n${skillIndex(skills)}`;
  const assemble = (...parts: string[]) => parts.map(s => s.trim()).join('\n\n');
  return {
    skillRoot,
    solver: assemble(shared, await role('solver'), skillSection),
    // 分支關閉時不讀 branch.md，自訂產品目錄與既有設定照常可用。
    ...(branches ? { branch: assemble(shared, await role('branch'), skillSection) } : {}),
    verifier: assemble(shared, await role('verifier'))
  };
}

interface Location { productDir: string; pi: LoadedPiConfig; runsRoot: string }

async function locate(options: Pick<LaunchOptions, 'product' | 'runsRoot'>, profile: ReleaseProfile): Promise<Location> {
  const productDir = await realpath(resolve(options.product ?? join(repoRoot, 'product'))).catch(refuse('product directory'));
  const pi = await loadPiConfig(profile.pi.configPath).catch(refuse('external Pi config'));
  const runsRoot = await outsideRepositories(options.runsRoot ?? join(homedir(), '.ctf-agent', 'runs'), productDir, 'run data root');
  return { productDir, pi, runsRoot };
}

/**
 * 啟用分支時，兩種 mode 實際取用的模型都必須能關閉思考：fast 以 `off` 開會話，deep 在軟截止切到 `off`。
 * 模型把 `off` 標為不支援時 Pi 會靜默換成別的層級，所以在啟動前拒絕。
 */
function assertBranchModels(pi: LoadedPiConfig): void {
  const fast = resolveBranchModel(pi, 'fast');
  if (!supportsThinkingLevel(pi, formatModelRef(fast.ref), 'off')) throw new Blocked(`${fast.field} does not support thinking level off; fast branches need it`);
  const deep = resolveBranchModel(pi, 'deep');
  if (!supportsThinkingLevel(pi, formatModelRef(deep.ref), 'off')) {
    throw new Blocked('enabling branches requires the deep branch model to support thinking level off (soft-deadline downgrade); point agents.branchDeep at a model with off enabled');
  }
}

async function completeAssets(options: Pick<LaunchOptions, 'toolImage'>, profile: ReleaseProfile, location: Location, deployment: DeploymentSettings, callbackToken: string | undefined, hostEnv: HostEnvironment): Promise<SharedReadOnlyAssets> {
  if (profile.budget.solverMaxBranches > 0) assertBranchModels(location.pi);
  const secrets = [...location.pi.secrets, ...(callbackToken ? [callbackToken] : [])];
  const { skillRoot, ...prompts } = await loadPrompts(location.productDir, secrets, profile.budget.solverMaxBranches > 0);
  const image = options.toolImage ? await inspectToolImage(options.toolImage, hostEnv) : undefined;
  return {
    ...location, secrets, ...(callbackToken ? { callbackToken } : {}), deployment, prompts, skillRoot, hostEnv,
    revision: { commit: git(repoRoot, 'rev-parse', 'HEAD') ?? 'unavailable', dirty: (git(repoRoot, 'status', '--porcelain') ?? '?') !== '' },
    ...(image ? { image } : {})
  };
}

/** 批次在建立任何目錄之前載入一次；任何一項失敗都是整批的設定拒絕。 */
export async function loadSharedAssets(options: Pick<LaunchOptions, 'product' | 'runsRoot' | 'toolImage' | 'hostEnv'>, profile: ReleaseProfile, deployment: DeploymentSettings): Promise<SharedReadOnlyAssets> {
  const hostEnv = resolveHostEnvironment(options.hostEnv);
  const location = await locate(options, profile);
  return completeAssets(options, profile, location, deployment, readCallbackToken(deployment), hostEnv);
}

/** `batches` 保留給批次父目錄。 */
function assertRunId(runId: string): void {
  if (!/^[\w.-]+$/.test(runId) || runId.startsWith('.') || runId === 'batches') throw new Blocked('invalid run id');
}

const isExisting = (error: unknown) => (error as NodeJS.ErrnoException).code === 'EEXIST';

/** run 葉目錄必須由本次建立：已存在（即使是空的）就拒絕，不接管、不清空。 */
export async function createRunDirectory(parent: string, runId: string): Promise<RunDirectories> {
  const runDir = join(parent, runId);
  try { await mkdir(runDir, { mode: 0o700 }); }
  catch (error) { throw isExisting(error) ? new RunDirectoryConflict() : error; }
  const at = (name: string) => join(runDir, name);
  for (const name of ['engine', 'workspace', 'state', 'evidence']) await mkdir(at(name), { mode: 0o700 });
  return { runDir, engineDir: at('engine'), workspaceDir: at('workspace'), stateDir: at('state'), evidenceDir: at('evidence') };
}

/** 建立 `<runsRoot>/batches/<batchId>/runs`。`batches` 必須是根目錄下的真實目錄，批次葉目錄由本次建立。 */
export async function createBatchDirectory(runsRoot: string, batchId: string): Promise<{ batchDir: string; runsDir: string }> {
  await mkdir(runsRoot, { recursive: true });
  const batches = join(await realpath(runsRoot), 'batches');
  const unsafe = () => new Blocked('batches directory must be a real directory under the run data root');
  try { await mkdir(batches, { recursive: true, mode: 0o700 }); }
  catch (error) { throw isExisting(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR' ? unsafe() : error; }
  if (!(await lstat(batches)).isDirectory() || await realpath(batches) !== batches) throw unsafe();
  const batchDir = join(batches, batchId);
  try { await mkdir(batchDir, { mode: 0o700 }); }
  catch (error) { throw isExisting(error) ? new Blocked('batch directory already exists') : error; }
  const runsDir = join(batchDir, 'runs');
  await mkdir(runsDir, { mode: 0o700 });
  return { batchDir, runsDir };
}

interface PinInput { list: ChallengeIndex; entry: ChallengeEntry; directories: RunDirectories; secrets: readonly string[]; signal?: AbortSignal }

/** 只解析、檢查並固定這一題；清單裡其他題目的內容不在此讀取。 */
async function pinChallenge({ list, entry, directories, secrets, signal }: PinInput): Promise<PreparedChallenge> {
  const challenge = parseChallengeEntry(entry, dirname(list.path));
  await validateChallengeFiles(challenge);
  return prepareRun({
    challenge, challengeListPath: list.path, reachabilityTimeoutMs: list.reachabilityTimeoutMs,
    workspace: directories.workspaceDir, evidence: directories.evidenceDir, secrets, ...(signal ? { signal } : {})
  });
}

/** 拒絕原因寫入該 run 的證據後拋出。證據寫不出去時拋出寫入錯誤，不偽裝成配置拒絕。 */
async function rejectPreparation(evidenceDir: string, secrets: readonly string[], cause: unknown): Promise<never> {
  const redactor = createRedactor(secrets), reason = redactor.text(cause instanceof Error ? cause.message : String(cause));
  await writeFile(join(evidenceDir, 'run-prep-rejection.json'), JSON.stringify({ reason, at: new Date().toISOString() }, null, 2), { flag: 'wx', mode: 0o600 });
  throw cause instanceof Blocked ? new Blocked(reason.replace(/^blocked_configuration: /, '')) : cause;
}

interface ToolImageInput {
  image: NonNullable<SharedReadOnlyAssets['image']>;
  challenge: PreparedChallenge;
  secrets: readonly string[];
  directories: RunDirectories;
  /** `crates`／`deps` 是本次可寫快取；`*Seed` 是只讀的預熱來源。 */
  cache: { crates: string; deps: string; crateSeed?: string; depSeed?: string };
  options: Pick<LaunchOptions, 'allowFakeIpProxy' | 'depProxy' | 'depTimeoutMs'>;
  hostEnv: HostEnvironment;
  limits?: PrefetchRunLimits;
  signal?: AbortSignal;
}

async function prepareToolImage({ image, challenge, secrets, directories, cache, options, hostEnv, limits, signal }: ToolImageInput): Promise<PreparedRun['toolImage']> {
  const redactor = createRedactor(secrets);
  const evidence = (name: string, value: unknown) => writeFile(join(directories.evidenceDir, name), JSON.stringify(redactor.value(value).value, null, 2), { flag: 'wx', mode: 0o600 });
  await evidence('tool-image.json', image);
  const materials = [{ challenge: challenge.id, dir: challenge.materialsDir }];
  const common = { image: image.id, materials, stateDir: directories.stateDir, ...(limits ? { limits } : {}), ...(signal ? { signal } : {}) };
  const crates = await prefetchCrates({ ...common, cacheDir: cache.crates, hostEnv, ...(cache.crateSeed ? { seedCacheDir: cache.crateSeed } : {}) });
  const deps = await prefetchDeps({
    ...common, cacheDir: cache.deps, hostEnv, ...(cache.depSeed ? { seedCacheDir: cache.depSeed } : {}),
    ...(options.allowFakeIpProxy ? { allowFakeIpProxy: true } : {}), ...(options.depProxy ? { proxyUrl: options.depProxy } : {}), ...(options.depTimeoutMs !== undefined ? { runtimeTimeoutMs: options.depTimeoutMs } : {})
  });
  const mounts = [...crates.mounts, ...deps.mounts];
  await evidence('prefetch.json', { crates, maven: deps.maven, runtimes: deps.runtimes, errors: deps.errors, durationMs: deps.durationMs, mounts, allowFakeIpProxy: options.allowFakeIpProxy === true, depProxyConfigured: !!options.depProxy });
  const summary = formatToolSummary(image.inventory, mounts);
  return { image: image.image, id: image.id, mounts, ...(summary ? { summary } : {}), ...(deps.mounts.some(m => m.target === DEPS_MOUNT || m.target.startsWith(`${DEPS_MOUNT}/`)) ? { env: { CTF_DEPS: DEPS_MOUNT } } : {}) };
}

function assemble(shared: SharedReadOnlyAssets, run: Pick<PreparedRun, 'runId' | 'experiencePath' | 'challenge' | 'toolImage'>, directories: RunDirectories): PreparedRun {
  const { runDir, engineDir, evidenceDir, stateDir } = directories;
  return {
    runId: run.runId, runDir, engineDir, evidenceDir, stateDir, experiencePath: run.experiencePath,
    secrets: [...shared.secrets], ...(shared.callbackToken ? { callbackToken: shared.callbackToken } : {}),
    // 子 Run 或 SDK 可能改寫巢狀設定，每題各持一份。
    pi: structuredClone(shared.pi), deployment: structuredClone(shared.deployment), challenge: run.challenge,
    prompts: { ...shared.prompts }, skillRoot: shared.skillRoot, hostEnv: shared.hostEnv, ...(run.toolImage ? { toolImage: run.toolImage } : {}), revision: { ...shared.revision }
  };
}

function selectEntry(list: ChallengeIndex, id: string | undefined): ChallengeEntry {
  if (id === undefined) {
    if (list.entries.length > 1) throw new Blocked('challenge list has several challenges; pass --challenge <id> or --batch');
    return list.entries[0]!;
  }
  const entry = list.entries.find(e => e.id === id);
  if (!entry) throw new Blocked(`challenge not found in list: ${id}`);
  return entry;
}

/** 單題入口的準備：清單只有一題，或以 `challenge` 指定其中一題。 */
export async function prepare(options: LaunchOptions, profile: ReleaseProfile): Promise<PreparedRun> {
  const hostEnv = resolveHostEnvironment(options.hostEnv);
  const location = await locate(options, profile);
  const runId = options.runId ?? `run_${randomUUID()}`;
  assertRunId(runId);
  await mkdir(location.runsRoot, { recursive: true });
  const directories = await createRunDirectory(await realpath(location.runsRoot), runId);

  const experiencePath = options.experience === 'isolated' ? join(directories.stateDir, 'experience.jsonl')
    : options.experience ? await outsideRepositories(options.experience, location.productDir, 'experience file') : join(location.runsRoot, 'experience.jsonl');

  const deployment = effectiveDeployment(profile.deployment), secrets = [...location.pi.secrets];
  let callbackToken: string | undefined, challenge: PreparedChallenge;
  try {
    assertDeployment(profile, deployment, options, hostEnv);
    callbackToken = readCallbackToken(deployment);
    if (callbackToken) secrets.push(callbackToken);
    const list = await loadProfileChallenges(profile);
    challenge = await pinChallenge({ list, entry: selectEntry(list, options.challenge), directories, secrets, ...(options.signal ? { signal: options.signal } : {}) });
  } catch (cause) {
    if (options.signal?.aborted) throw new PreparationCancelled(directories.runDir);
    return await rejectPreparation(directories.evidenceDir, secrets, cause);
  }
  const shared = await completeAssets(options, profile, location, deployment, callbackToken, hostEnv);
  const cache = (name: string) => join(homedir(), '.ctf-agent', name);
  const toolImage = shared.image ? await prepareToolImage({
    image: shared.image, challenge, secrets, directories, options, hostEnv: shared.hostEnv,
    cache: { crates: options.crateCache ?? cache('crate-cache'), deps: options.depCache ?? cache('dep-cache') },
    ...(options.signal ? { signal: options.signal } : {})
  }) : undefined;
  if (options.signal?.aborted) throw new PreparationCancelled(directories.runDir);
  return assemble(shared, { runId, experiencePath, challenge, ...(toolImage ? { toolImage } : {}) }, directories);
}

export interface BatchRunInput {
  readonly shared: SharedReadOnlyAssets;
  readonly list: ChallengeIndex;
  readonly entry: ChallengeEntry;
  readonly runId: string;
  readonly directories: RunDirectories;
  readonly options: Pick<LaunchOptions, 'crateCache' | 'depCache' | 'allowFakeIpProxy' | 'depProxy' | 'depTimeoutMs'>;
  readonly limits: PrefetchRunLimits;
  readonly signal: AbortSignal;
}

/**
 * 批次的一題：經驗檔固定在本 run 內；可寫快取一律私有，使用者指定的 `crateCache`／`depCache` 只作唯讀預熱來源。
 */
export async function prepareBatchRun({ shared, list, entry, runId, directories, options, limits, signal }: BatchRunInput): Promise<PreparedRun> {
  const secrets = [...shared.secrets];
  let challenge: PreparedChallenge;
  try {
    challenge = await pinChallenge({ list, entry, directories, secrets, signal });
  } catch (cause) {
    if (signal.aborted) throw new PreparationCancelled(directories.runDir);
    return await rejectPreparation(directories.evidenceDir, secrets, cause);
  }
  let toolImage: PreparedRun['toolImage'];
  if (shared.image) {
    const prefetch = join(directories.stateDir, 'prefetch');
    await mkdir(prefetch, { mode: 0o700 });
    toolImage = await prepareToolImage({
      image: shared.image, challenge, secrets, directories, options, hostEnv: shared.hostEnv, limits, signal,
      cache: {
        crates: join(prefetch, 'crates'), deps: join(prefetch, 'deps'),
        ...(options.crateCache ? { crateSeed: options.crateCache } : {}), ...(options.depCache ? { depSeed: options.depCache } : {})
      }
    });
  }
  if (signal.aborted) throw new PreparationCancelled(directories.runDir);
  return assemble(shared, { runId, experiencePath: join(directories.stateDir, 'experience.jsonl'), challenge, ...(toolImage ? { toolImage } : {}) }, directories);
}
