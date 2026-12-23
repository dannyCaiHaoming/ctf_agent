import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContextSettings } from '../../../apps/cli/src/composition/releaseProfile.js';
import { type ControlService } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import { collectLayer } from '../../../apps/launcher/src/launch.js';
import { loadInstalledSkills, type InstalledSkill } from '../../../apps/launcher/src/method-index.js';
import { bindSession, bindWorking, createStubService, createToolCaller, materialsIn, sharedChallenges, storeIn, stubClient } from './bound-service.js';
import type { TempCleanup } from './temp-cleanup.js';
import { internalsOf } from './control-service-internals.js';
import { buildControlService } from './control-service-harness.js';

/**
 * Skill and context-delivery fixtures shared by the V17 Context / Method-Index / Skills / Knowledge contract files (§4).
 * Nothing here asserts, swallows an error or caches mutable state: every fixture is built per call, and the ControlService
 * fixtures register their temp directory, store and service on the caller's per-case `TempCleanup` registry.
 */

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const PRODUCT_DIR = join(REPO_ROOT, 'product');

// ---- Real product skills ----

/** Copies every product `skills/` file (as the launcher layers it) under `skillRoot`; returns the copied layer items. */
export async function copyRealSkillsTo(skillRoot: string): Promise<Array<{ source: string; target: string }>> {
  const items = (await collectLayer(PRODUCT_DIR)).filter(item => item.target.startsWith('skills/'));
  for (const item of items) {
    const dest = join(skillRoot, item.target.slice('skills/'.length));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(item.source, dest);
  }
  return items;
}

/** Loads the installed view of the real product skills from a fresh copy that is removed again before returning (no cache). */
export async function loadRealInstalledSkills(prefix: string): Promise<InstalledSkill[]> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    await copyRealSkillsTo(join(root, 'skills'));
    return await loadInstalledSkills(join(root, 'skills'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---- Synthetic skills ----

export interface SyntheticSkillOptions {
  /** SKILL.md description; defaults to `Synthetic skill <name>. Second sentence.` */
  description?: string;
  /** Extra frontmatter lines inserted before the closing `---` (each ending in a newline). */
  extra?: string;
}

export const skillMd = (name: string, options: SyntheticSkillOptions = {}) =>
  `---\nname: ${name}\ndescription: ${options.description ?? `Synthetic skill ${name}. Second sentence.`}\n${options.extra ?? ''}---\nbody\n`;

/** Writes `<skillRoot>/<name>/SKILL.md` and, only when `refs` is given, `references/<file>` for each entry (an empty object makes an empty directory). */
export function writeSkill(skillRoot: string, name: string, refs?: Record<string, string>, options: SyntheticSkillOptions = {}): void {
  mkdirSync(join(skillRoot, name), { recursive: true });
  writeFileSync(join(skillRoot, name, 'SKILL.md'), skillMd(name, options));
  if (!refs) return;
  mkdirSync(join(skillRoot, name, 'references'), { recursive: true });
  for (const [file, content] of Object.entries(refs)) writeFileSync(join(skillRoot, name, 'references', file), content);
}

/** Reference body with an optional frontmatter usage note (the note becomes the method_index / hint text). */
export const notedReference = (ref: string, note: string) => note ? `---\ndescription: ${note}\n---\n# ${ref}\n` : `# ${ref}\nplain body\n`;

/** A reference body of exactly `bytes` ASCII bytes. */
export const sizedReference = (tag: string, bytes: number) => `# ${tag}\n` + 'x'.repeat(bytes - tag.length - 3);

/** Eight 7,000 B files (56 KB > the 24 KB cap): the shape that motivated dispatch-named delivery. */
export const EIGHT_REFERENCE_NAMES = ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'] as const;
export const eightReferences = () => Object.fromEntries(EIGHT_REFERENCE_NAMES.map(n => [`${n}.md`, sizedReference(n, 7000)]));

// ---- Skill loads and dispatch text ----

/** A completed native `skill` tool part, through the real `process.event` path. */
export const nativeSkillLoad = (service: ControlService, session: string, name: string, callID = `sk-${session}-${name}`) =>
  service.handle(session, 'process.event', {
    part: { type: 'tool', sessionID: session, messageID: `m-${callID}`, callID, tool: 'skill', state: { status: 'completed', input: { name }, output: 'loaded' } }
  });

/** Records a completed load without touching the experience store, so the projection version stays exactly the visible one. */
export const recordSkillLoad = (service: ControlService, session: string, name: string) =>
  internalsOf(service).skills.recordCompletedSkill(service.bindings.get(session), name);

export const recordDispatchText = (service: ControlService, session: string, text: string) => internalsOf(service).skills.recordDispatchText(session, text);

// ---- context.presented records ----

/** Admits a prepared chat.message projection through `model.call`, which records `context.presented`. */
export const presentContext = (service: ControlService, session: string, res: { version: string }, messageID: string, agent = 'domain-solver') =>
  service.handle(session, 'model.call', {
    agent, provider: 'stub', model: 'scripted', messageID,
    contextDeliveries: [{ version: res.version, placement: 'chat.message', messageID }]
  });

export const presentedRecords = (service: ControlService, session: string) =>
  service.audit.filter(a => a.op === 'context.presented' && a.sessionID === session);

/** Detail of the session's latest `context.presented` record; throws when there is none. */
export function lastPresentedDetail(service: ControlService, session: string): any {
  const last = presentedRecords(service, session).at(-1);
  if (!last) throw new Error(`no context.presented record for session ${session}`);
  return last.detail;
}

// ---- ControlService fixtures ----

/**
 * Method-index fixture (two challenges, 60 s run, skills under `opencode/config/opencode/skills`, created lazily by the
 * test): Recon, Solver, Engineer, Verifier, Critic, Intake, Strategy and Reference sessions, plus one seed fact on X.
 * `context` is passed only when given, so "no option" and an explicit setting stay distinct.
 */
export function createMethodIndexFixture(cleanup: TempCleanup, opts?: { context?: Partial<ContextSettings> }) {
  const root = cleanup.tempDir('method-index-');
  const workdir = join(root, 'opencode');
  const skillRoot = join(workdir, 'config', 'opencode', 'skills');
  const materialsX = join(root, 'workspace', 'X', 'materials');
  const materialsY = join(root, 'workspace', 'Y', 'materials');
  mkdirSync(workdir, { recursive: true });
  mkdirSync(materialsX, { recursive: true });
  mkdirSync(materialsY, { recursive: true });
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanup.register(() => store.close());

  const service = buildControlService({
    ...(opts?.context ? { context: opts.context } : {}),
    client: stubClient() as never,
    runId: 'A',
    experienceStore: store,
    workdir,
    skillRoot,
    expiresAt: Date.now() + 60_000,
    budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 3 },
    challenges: [
      { id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materialsX },
      { id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materialsY }
    ]
  });

  service.bindRoot('root');
  const bindRole = (sessionID: string, role: any, challengeId?: string) => bindWorking(service, sessionID, role, challengeId);
  bindRole('recon-1', 'recon', 'X');
  bindRole('recon-2', 'recon', 'X');
  bindRole('recon-y', 'recon', 'Y');
  bindRole('solver-1', 'domain-solver', 'X');
  bindRole('solver-2', 'domain-solver', 'X');
  bindRole('engineer-1', 'engineer', 'X');
  bindRole('verifier-1', 'verifier', 'X');
  bindRole('critic-1', 'recovery-critic');
  bindRole('intake-1', 'intake');
  bindRole('strategy-1', 'strategy');
  bindRole('ref-1', 'reference');
  bindRole('ref-x1', 'reference', 'X');
  bindRole('ref-x2', 'reference', 'X');

  // Seed one active challenge row so Coordinator view renders full/delta views cleanly.
  store.note({ run: 'A', challenge: 'X', session: 'recon-1', role: 'recon', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);

  return { root, workdir, skillRoot, store, service, bindRole };
}

/**
 * r36 fixture (two challenges, 30 min run, empty skill root created up front): Recon, three X Solvers, a Y Solver, an X
 * Reference session and a Critic, one seed fact on X, and a numbered `tool.execute` caller. Cleanup stops the service
 * first, then closes the store, then removes the directory.
 */
export function createSolverRefsFixture(cleanup: TempCleanup) {
  const root = cleanup.tempDir('r36-');
  const skillRoot = join(root, 'opencode', 'config', 'opencode', 'skills');
  mkdirSync(skillRoot, { recursive: true });
  const materials = (id: string) => { const d = join(root, 'workspace', id, 'materials'); mkdirSync(d, { recursive: true }); return d; };
  const store = storeIn(cleanup, root);
  const service = createStubService(root, {
    experienceStore: store, skillRoot,
    expiresAt: Date.now() + 30 * 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 3 },
    challenges: ['X', 'Y'].map(id => ({ id, title: null, target: null, reachability: null, materials: [], materialsDir: materials(id) }))
  });
  cleanup.register(() => service.stopAll('test'));
  service.bindRoot('root');
  const bind = (sessionID: string, role: string, challengeId?: string) => bindWorking(service, sessionID, role, challengeId);
  bind('recon-1', 'recon', 'X');
  bind('solver-1', 'domain-solver', 'X');
  bind('solver-2', 'domain-solver', 'X');
  bind('solver-3', 'domain-solver', 'X');
  bind('solver-y', 'domain-solver', 'Y');
  bind('ref-x1', 'reference', 'X');
  bind('critic', 'recovery-critic');
  store.note({ run: 'A', challenge: 'X', session: 'recon-1', role: 'recon', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);
  const { call } = createToolCaller(service);
  return { root, skillRoot, store, service, bind, call };
}

// ---- Fixtures shared by the reminder and reference-delivery files ----

const SYNTH_METHOD: SyntheticSkillOptions = { description: 'Synthetic method skill. Second sentence.' };

/** `skill-a` (an un-noted and a noted reference) and `skill-b` (the same base name with another note). */
export function writeMethodSkillPair(skillRoot: string): void {
  writeSkill(skillRoot, 'skill-a', { 'a-only.md': notedReference('a-only', ''), 'shared.md': notedReference('shared', 'Note A.') }, SYNTH_METHOD);
  writeSkill(skillRoot, 'skill-b', { 'shared.md': notedReference('shared', 'Note B.') }, SYNTH_METHOD);
}

/**
 * r21 fixture (challenges X and Y, 30 min run, one synthetic skill): Recon and Domain Solver sessions on each and a Critic;
 * `context` is always forwarded. `assign` clears the role's declaration first.
 */
export function createAssignHintFixture(cleanup: TempCleanup, context: Record<string, unknown> = {}) {
  const root = cleanup.tempDir('r21-');
  const skillRoot = join(root, 'skills');
  writeSkill(skillRoot, 'synth-method', { 'a-noted.md': '---\ndescription: Synthetic usage note.\n---\n# A\n', 'b-plain.md': '# B\nplain body\n' }, SYNTH_METHOD);
  const materials = materialsIn(root);
  const store = storeIn(cleanup, root);
  const service = createStubService(root, { experienceStore: store, skillRoot, context: context as never,
    expiresAt: Date.now() + 30 * 60000, budget: { maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3 }, challenges: sharedChallenges(materials) });
  cleanup.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, role, challenge] of [['recon-x', 'recon', 'X'], ['solver-x', 'domain-solver', 'X'], ['recon-y', 'recon', 'Y'], ['solver-y', 'domain-solver', 'Y']] as const) {
    // Solver sessions carry no running execution, so a new domain-solver assign is not refused by the one-solver slot.
    if (role === 'domain-solver') bindSession(service, id, role, challenge);
    else bindWorking(service, id, role, challenge);
  }
  bindWorking(service, 'critic', 'recovery-critic');
  const { call } = createToolCaller(service);
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  // Each assign starts from a cleared declaration, like a Coordinator re-declaring before another dispatch.
  const assign = async (role: string, challenge: string) => { await call('root', 'challenge.unassign', { role }); return call('root', 'challenge.assign', { role, challenge }); };
  return { service, store, call, note, assign };
}
