/**
 * run 開始前的準備：資料位置、部署護欄、材料固定、產品提示、工具映像與依賴預取。
 * 全部成功才開始計時；任何一項不符就拒絕啟動，原因寫入 evidence/run-prep-rejection.json。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Blocked } from './blocked.js';
import { prefetchCrates, type Mount } from './crate-prefetch.js';
import { prefetchDeps } from './dep-prefetch.js';
import { git, inside, nearest, resolveReal } from './files.js';
import { DEPS_MOUNT } from './job-tools.js';
import type { LaunchOptions } from './launch.js';
import { loadPiConfig, type LoadedPiConfig } from './pi-config.js';
import { effectiveDeployment, type DeploymentSettings, type ReleaseProfile } from './profile.js';
import { prepareRun, type PreparedChallenge } from './run-prep.js';
import { validateSkillRouteRules } from './skill-routing.js';
import { listSkills, parseFrontmatter, skillIndex } from './skills.js';
import { formatToolSummary, inspectToolImage } from './tool-image.js';

export interface PreparedRun {
  runId: string; runDir: string; engineDir: string; evidenceDir: string; stateDir: string;
  /** 跨 run 經驗檔。 */
  experiencePath: string;
  secrets: string[]; callbackToken?: string; pi: LoadedPiConfig; deployment: DeploymentSettings; challenges: PreparedChallenge[];
  /** `branch` 只在啟用分支時載入。 */
  prompts: { solver: string; branch?: string; verifier: string }; skillRoot: string;
  toolImage?: { image: string; id: string; summary?: string; mounts: Mount[]; env?: Record<string, string> };
  revision: { commit: string; dirty: boolean };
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
function assertDeployment(profile: ReleaseProfile, deployment: DeploymentSettings, options: LaunchOptions): void {
  const { budget } = profile, explicit = profile.deployment?.mode, { callback } = deployment;
  if (budget.allowCallbackHttpStatic && (explicit !== 'local-docker' || callback?.policy !== 'allowed' || callback.backend !== 'local-listener')) {
    throw new Blocked('budget.allowCallbackHttpStatic requires an explicit deployment.mode local-docker with an allowed local-listener callback');
  }
  if (budget.allowHttpBodyPacing && explicit !== 'local-docker') throw new Blocked('budget.allowHttpBodyPacing requires an explicit deployment.mode local-docker');
  if (deployment.sharedOriginBlocked === true) throw new Blocked('remote-competition blocked: shared platform origin cannot separate management operations');
  if (deployment.teamQuotaEnforced === false) throw new Blocked('remote-competition blocked: the team quota cannot be enforced by this process');
  if (deployment.mode === 'remote-competition' && !options.toolImage) throw new Blocked('remote-competition requires an isolated tool-image runner (--tool-image)');
  if (!options.toolImage && options.allowHostJobs !== true) throw new Blocked('job isolation requires a tool image (--tool-image); pass --allow-host-jobs to run jobs on the host explicitly');
}

async function loadPrompts(productDir: string, secrets: readonly string[], branches: boolean) {
  const read = async (file: string) => {
    const text = await readFile(join(productDir, file), 'utf8').catch(() => { throw new Blocked(`product asset missing: ${file}`); });
    if (secrets.some(s => text.includes(s))) throw new Blocked(`control credential found in product asset ${file}`);
    return text;
  };
  const skillRoot = join(productDir, 'skills'), skills = await listSkills(skillRoot);
  for (const skill of skills) for (const file of ['SKILL.md', ...skill.references]) {
    const text = await read(join('skills', skill.name, file));
    skill.fileBytes = { ...skill.fileBytes, [file]: Buffer.byteLength(text) };
  }
  validateSkillRouteRules(skills);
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

async function prepareToolImage(options: LaunchOptions, challenges: PreparedChallenge[], stateDir: string, evidenceDir: string): Promise<PreparedRun['toolImage']> {
  if (!options.toolImage) return undefined;
  const image = await inspectToolImage(options.toolImage), evidence = (name: string, value: unknown) => writeFile(join(evidenceDir, name), JSON.stringify(value, null, 2), { flag: 'wx' });
  await evidence('tool-image.json', image);
  const materials = challenges.map(c => ({ challenge: c.id, dir: c.materialsDir })), cache = (name: string) => join(homedir(), '.ctf-agent', name);
  const crates = await prefetchCrates({ image: image.id, materials, cacheDir: options.crateCache ?? cache('crate-cache'), stateDir });
  const deps = await prefetchDeps({ image: image.id, materials, cacheDir: options.depCache ?? cache('dep-cache'), stateDir,
    ...(options.allowFakeIpProxy ? { allowFakeIpProxy: true } : {}), ...(options.depProxy ? { proxyUrl: options.depProxy } : {}), ...(options.depTimeoutMs !== undefined ? { runtimeTimeoutMs: options.depTimeoutMs } : {}) });
  const mounts = [...crates.mounts, ...deps.mounts];
  await evidence('prefetch.json', { crates, maven: deps.maven, runtimes: deps.runtimes, errors: deps.errors, durationMs: deps.durationMs, mounts, allowFakeIpProxy: options.allowFakeIpProxy === true, depProxyConfigured: !!options.depProxy });
  const summary = formatToolSummary(image.inventory, mounts);
  return { image: image.image, id: image.id, mounts, ...(summary ? { summary } : {}), ...(deps.mounts.some(m => m.target === DEPS_MOUNT || m.target.startsWith(`${DEPS_MOUNT}/`)) ? { env: { CTF_DEPS: DEPS_MOUNT } } : {}) };
}

export async function prepare(options: LaunchOptions, profile: ReleaseProfile): Promise<PreparedRun> {
  const productDir = await realpath(resolve(options.product ?? join(repoRoot, 'product')));
  const pi = await loadPiConfig(profile.pi.configPath), secrets = [...pi.secrets];

  const runsRoot = await outsideRepositories(options.runsRoot ?? join(homedir(), '.ctf-agent', 'runs'), productDir, 'run data root');
  const runId = options.runId ?? `run_${randomUUID()}`;
  if (!/^[\w.-]+$/.test(runId) || runId.startsWith('.')) throw new Blocked('invalid run id');
  await mkdir(runsRoot, { recursive: true });
  const runDir = join(await realpath(runsRoot), runId);
  if (existsSync(runDir) && (await readdir(runDir)).length > 0) throw new Blocked('run directory already exists and is not empty');
  const at = (name: string) => join(runDir, name);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  for (const name of ['engine', 'workspace', 'state', 'evidence']) await mkdir(at(name), { recursive: true });

  const experiencePath = options.experience === 'isolated' ? at('state/experience.jsonl')
    : options.experience ? await outsideRepositories(options.experience, productDir, 'experience file') : join(runsRoot, 'experience.jsonl');

  const deployment = effectiveDeployment(profile.deployment);
  let callbackToken: string | undefined, challenges: PreparedChallenge[];
  try {
    assertDeployment(profile, deployment, options);
    const tokenEnv = deployment.callback?.policy === 'allowed' && deployment.callback.backend === 'remote-http-oast' ? deployment.callback.tokenEnv : undefined;
    if (tokenEnv) {
      callbackToken = process.env[tokenEnv];
      if (!callbackToken) throw new Blocked(`missing callback token environment variable: ${tokenEnv}`);
      secrets.push(callbackToken);
    }
    challenges = await prepareRun({ challengesPath: profile.challenges, workspace: at('workspace'), evidence: at('evidence'), secrets });
  } catch (cause) {
    const reason = secrets.reduce((text, s) => text.split(s).join('[redacted]'), cause instanceof Error ? cause.message : String(cause));
    await writeFile(at('evidence/run-prep-rejection.json'), JSON.stringify({ reason, at: new Date().toISOString() }, null, 2), { flag: 'wx' });
    throw cause instanceof Blocked ? new Blocked(reason.replace(/^blocked_configuration: /, '')) : cause;
  }
  const { skillRoot, ...prompts } = await loadPrompts(productDir, secrets, profile.budget.solverMaxBranches > 0);
  const toolImage = await prepareToolImage(options, challenges, at('state'), at('evidence'));
  return {
    runId, runDir, engineDir: at('engine'), evidenceDir: at('evidence'), stateDir: at('state'), experiencePath, secrets, ...(callbackToken ? { callbackToken } : {}),
    pi, deployment, challenges, prompts, skillRoot, ...(toolImage ? { toolImage } : {}),
    revision: { commit: git(repoRoot, 'rev-parse', 'HEAD') ?? 'unavailable', dirty: (git(repoRoot, 'status', '--porcelain') ?? '?') !== '' }
  };
}
