import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { CompletionJudge } from '../../../apps/launcher/src/completion-tools.js';
import { ControlService } from '../../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../../apps/launcher/src/experience-store.js';
import type { TempCleanup } from './temp-cleanup.js';

/**
 * Stage-1 fixture: challenge c1 (and optionally c2) with an exact-bytes completion judge for c1, a root transcript naming
 * the `solver` and `eng` tasks, and a Domain Solver already dispatched on c1. Per case on the caller's `temp`; nothing asserts.
 */
export async function createJudgedFixture(temp: TempCleanup, oracleText: string, extraChallenge = false) {
  const dir = temp.tempDir('stage1-opt-');
  const mat1 = join(dir, 'c1/materials');
  const mat2 = join(dir, 'c2/materials');
  await mkdir(mat1, { recursive: true });
  if (extraChallenge) await mkdir(mat2, { recursive: true });
  const store = new ExperienceStore(join(dir, 'experience.sqlite'));
  temp.register(async () => store.close());
  const oracle = Buffer.from(oracleText, 'utf8');
  const judge: CompletionJudge = {
    id: 'synthetic-exact',
    scope: 'synthetic/c1',
    timeoutMs: 5000,
    limits: { attempts: { kind: 'unlimited' } },
    submit: async ({ intent, challenge, bytes }) => {
      const ok = bytes.equals(oracle);
      return { intent, challenge, status: ok ? 'accepted' : 'rejected', completed: ok, ...(ok ? {} : { rejection: 'wrong_answer' }) };
    },
  };
  const identities: Record<string, { parentID: string; agent: string }> = {
    solver: { parentID: 'root', agent: 'domain-solver' },
    eng: { parentID: 'root', agent: 'engineer' },
  };
  const challenges = [
    { id: 'c1', title: 'C1', target: null, materialsDir: mat1, materials: [], reachability: null },
    ...(extraChallenge ? [{ id: 'c2', title: 'C2', target: null, materialsDir: mat2, materials: [], reachability: null }] : []),
  ];
  const service = new ControlService({
    client: {
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ data: identities[sessionID] }),
        messages: async () => ({
          data: [{
            info: { id: 'u-root', role: 'user' },
            parts: [
              { type: 'tool', tool: 'task', callID: 'd-solver', state: { metadata: { sessionId: 'solver' } } },
              { type: 'tool', tool: 'task', callID: 'd-eng', state: { metadata: { sessionId: 'eng' } } },
              { type: 'tool', tool: 'task', callID: 'd-eng-wrap', state: { metadata: { sessionId: 'eng' } } },
            ],
          }],
        }),
        children: async () => ({ data: [] }),
        abort: async () => ({ data: true }),
      },
    } as never,
    runId: 'run-stage1',
    budget: { maxModelCalls: 40, maxObservableTokens: 500000 },
    expiresAt: Date.now() + 600000,
    workdir: join(dir, 'opencode'),
    skillRoot: dir,
    experienceStore: store,
    challenges,
    completionJudges: { c1: judge },
  });
  service.bindRoot('root');
  temp.register(() => service.stopAll('cleanup'));

  await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'c1' } });
  await service.handle('root', 'tool.before', { tool: 'task', callID: 'd-solver', args: { subagent_type: 'domain-solver', background: true } });
  await service.handle('solver', 'chat.message', { agent: 'domain-solver', messageID: 'u-solver' });

  const exec = (sid: string, tool: string, args: Record<string, unknown>, callID = `${tool}-${Math.random()}`) =>
    service.handle(sid, 'tool.execute', { tool, callID, args }) as Promise<Record<string, unknown>>;

  return { service, exec };
}
