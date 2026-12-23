import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ControlService, PRODUCT_DISABLED_ROLES } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import type { TempCleanup } from './temp-cleanup.js';
import { buildControlService } from './control-service-harness.js';

/**
 * MVP-1 dispatch fixture: challenges X (optional primary and extra targets) and Y, synthetic skills, a root transcript
 * built from the registered dispatches, and formal `dispatch` (optional assign, foreground task, first message) and
 * `callTool` (tool.before then tool.execute) paths. `disabledRoles` is forwarded as given, so omission keeps the
 * product default. Every resource belongs to the caller's per-case `temp` registry; nothing here asserts.
 */
export async function makeControlFixture(temp: TempCleanup, options: {
  target?: string;
  extraTargets?: string[];
  allowHttpBatch?: boolean;
  disabledRoles?: readonly (typeof PRODUCT_DISABLED_ROLES)[number][];
  withSkills?: Record<string, Record<string, string>>;
} = {}) {
  const root = temp.tempDir('mvp1-audit-');
  const workdir = join(root, 'opencode');
  const skillRoot = join(workdir, 'config', 'opencode', 'skills');
  const materialsDir = join(root, 'workspace', 'X', 'materials');
  const materialsDirY = join(root, 'workspace', 'Y', 'materials');
  await mkdir(workdir, { recursive: true });
  await mkdir(skillRoot, { recursive: true });
  await mkdir(materialsDir, { recursive: true });
  await mkdir(materialsDirY, { recursive: true });

  for (const [skill, refs] of Object.entries(options.withSkills ?? {})) {
    await mkdir(join(skillRoot, skill, 'references'), { recursive: true });
    await writeFile(join(skillRoot, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: Synthetic skill. Second sentence.\n---\n# ${skill}\n`);
    for (const [ref, content] of Object.entries(refs)) {
      await writeFile(join(skillRoot, skill, 'references', `${ref}.md`), content);
    }
  }

  const store = new ExperienceStore(join(root, 'experience.sqlite'), []);
  temp.register(() => store.close());
  let service!: ControlService;
  const agents = new Map<string, string>();
  const client = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
      messages: async ({ sessionID }: { sessionID: string }) => ({
        data: sessionID === 'root'
          ? [{
              info: { id: 'dispatches', sessionID: 'root', role: 'user' },
              parts: service.audit
                .filter(r => r.op === 'dispatch.register' && r.allow)
                .map(r => {
                  const callID = (r.detail as { callID: string }).callID;
                  const child = (r.detail as { childID?: string }).childID ?? callID.replace(/^dispatch-/, '');
                  return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: child } } };
                })
            }]
          : []
      }),
      children: async () => ({ data: [] }),
      abort: async () => ({ data: true })
    }
  };
  const primary = options.target
    ? { protocol: 'http' as const, url: options.target, host: '127.0.0.1', port: Number(new URL(options.target).port) }
    : null;
  const extras = (options.extraTargets ?? []).map(u => ({
    protocol: 'http' as const, url: u, host: '127.0.0.1', port: Number(new URL(u).port)
  }));
  service = buildControlService({
    client: client as never,
    runId: 'run-mvp1',
    experienceStore: store,
    workdir,
    skillRoot,
    expiresAt: Date.now() + 120_000,
    disabledRoles: options.disabledRoles,
    budget: {
      maxModelCalls: 100,
      maxObservableTokens: 100_000,
      maxToolJobs: 10,
      ...(options.allowHttpBatch !== undefined ? { allowHttpBatch: options.allowHttpBatch } : {})
    },
    challenges: [
      { id: 'X', title: null, target: primary, ...(extras.length ? { extraTargets: extras } : {}), reachability: null, materials: [], materialsDir },
      { id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materialsDirY }
    ]
  });
  temp.register(() => service.stopAll('test cleanup'));
  service.bindRoot('root');

  let seq = 0;
  const dispatch = async (sessionID: string, role: string, challenge?: string, taskArgs: Record<string, unknown> = {}) => {
    agents.set(sessionID, role);
    if (challenge) {
      await service.handle('root', 'tool.execute', { tool: 'challenge.assign', callID: `assign-${++seq}`, args: { role, challenge } });
    }
    const callID = `dispatch-${sessionID}`;
    await service.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: false, ...taskArgs } });
    await service.handle(sessionID, 'chat.message', { agent: role, messageID: `msg-${++seq}` });
  };
  const callTool = async (sessionID: string, tool: string, args: Record<string, unknown>, callID = `c-${++seq}`) => {
    await service.handle(sessionID, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID, args });
    return service.handle(sessionID, 'tool.execute', { tool, callID, messageID: `m-${seq}`, args }) as Promise<any>;
  };
  return { root, workdir, skillRoot, store, service, dispatch, callTool };
}
