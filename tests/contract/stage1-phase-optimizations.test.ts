import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import type { CompletionJudge } from '../../apps/launcher/src/completion-tools.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const f of clean.splice(0).reverse()) await f();
});

async function fixture(oracleText: string, extraChallenge = false) {
  const dir = await mkdtemp(join(tmpdir(), 'stage1-opt-'));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const mat1 = join(dir, 'c1/materials');
  const mat2 = join(dir, 'c2/materials');
  await mkdir(mat1, { recursive: true });
  if (extraChallenge) await mkdir(mat2, { recursive: true });
  const store = new ExperienceStore(join(dir, 'experience.sqlite'));
  clean.push(async () => store.close());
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
  clean.push(() => service.stopAll('cleanup'));

  await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'c1' } });
  await service.handle('root', 'tool.before', { tool: 'task', callID: 'd-solver', args: { subagent_type: 'domain-solver', background: true } });
  await service.handle('solver', 'chat.message', { agent: 'domain-solver', messageID: 'u-solver' });

  const exec = (sid: string, tool: string, args: Record<string, unknown>, callID = `${tool}-${Math.random()}`) =>
    service.handle(sid, 'tool.execute', { tool, callID, args }) as Promise<Record<string, unknown>>;

  return { service, exec };
}

describe('stage-1 optimizations: solved stop_and_report silencing and wrong_answer boundary facts', () => {
  it('suppresses stop_and_report reminders for host-confirmed solved challenges while keeping unsolved challenges warned', async () => {
    const oracle = 'SYNTHETIC_TOKEN_0123456789';
    const { service, exec } = await fixture(oracle, true);

    // Seed workbook open questions, hypotheses, facts, and proposed candidate on c1 and c2.
    await exec('root', 'recon.note', { challenge: 'c1', slot: 'questions', text: 'open question on c1' });
    await exec('root', 'recon.note', { challenge: 'c2', slot: 'questions', text: 'open question on c2' });
    await exec('solver', 'workspace.write', { path: 'work/out.txt', content: oracle });
    const pub = await exec('solver', 'artifact.publish', { source: 'file', path: 'work/out.txt' });
    await exec('solver', 'recon.note', { slot: 'facts', text: 'observed token', evidence_refs: [pub.ref] });
    await exec('solver', 'recon.note', { slot: 'candidate', status: 'proposed', text: 'proposed candidate', evidence_refs: [pub.ref] });

    // Before c1 is solved, stop_and_report warns for both c1 and c2.
    const before = await exec('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'pre-solve check' });
    expect((before.warnings as string[]).some(w => w.startsWith('c1:'))).toBe(true);
    expect((before.warnings as string[]).some(w => w.startsWith('c2:'))).toBe(true);

    // Package exact bytes and confirm solved via host-bound judge.
    await exec('root', 'challenge.assign', { role: 'engineer', challenge: 'c1' });
    await service.handle('root', 'tool.before', { tool: 'task', callID: 'd-eng', args: { subagent_type: 'engineer', background: true } });
    await service.handle('eng', 'chat.message', { agent: 'engineer', messageID: 'u-eng' });
    const pkg = await exec('eng', 'package.publish', {
      candidate: { ref: pub.ref, start: 0, end: oracle.length },
      files: [{ kind: 'artifact', ref: pub.ref, path: 'evidence/out.txt', purpose: 'evidence' }],
      extraction: 'exact token bytes',
      premises: [],
    });
    expect(pkg.warnings).toBeUndefined();

    const completed = await exec('root', 'completion.request', { challenge: 'c1', version: pkg.version });
    expect(completed.solved).toBe(true);
    expect(completed.candidateFacts).toBeUndefined();

    // After c1 is confirmed solved, c1-scoped stop_and_report emits no warnings, while run-scoped still warns on unsolved c2.
    const afterC1 = await exec('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', challenge: 'c1', summary: 'c1 solved' });
    expect(afterC1.warnings).toBeUndefined();

    const afterRun = await exec('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'run finalize' });
    expect((afterRun.warnings as string[]).some(w => w.startsWith('c1:'))).toBe(false);
    expect((afterRun.warnings as string[]).some(w => w.startsWith('c2:'))).toBe(true);
  });

  it('flags JSON-wrapped and trailing-newline candidates on package.publish and completion.request wrong_answer without leaking bytes', async () => {
    const oracle = 'SYNTHETIC_SECRET_VALUE_43B_EXAMPLE_01234567';
    const wrapped = `{"name":"${oracle}","id":1}`;
    const { service, exec } = await fixture(oracle, false);

    await exec('solver', 'workspace.write', { path: 'work/resp.json', content: wrapped });
    const pub = await exec('solver', 'artifact.publish', { source: 'file', path: 'work/resp.json' });
    await exec('solver', 'recon.note', { slot: 'candidate', status: 'proposed', text: 'candidate in resp.json', evidence_refs: [pub.ref] });

    await exec('root', 'challenge.assign', { role: 'engineer', challenge: 'c1' });
    await service.handle('root', 'tool.before', { tool: 'task', callID: 'd-eng-wrap', args: { subagent_type: 'engineer', background: true } });
    await service.handle('eng', 'chat.message', { agent: 'engineer', messageID: 'u-eng-wrap' });

    // 1. Whole JSON wrapper published as candidate triggers non-blocking warning.
    const pkgWrapped = await exec('eng', 'package.publish', {
      candidate: { ref: pub.ref, start: 0, end: wrapped.length },
      files: [{ kind: 'artifact', ref: pub.ref, path: 'evidence/resp.json', purpose: 'evidence' }],
      extraction: 'raw json mistakenly kept whole',
      premises: [],
    });
    expect(Array.isArray(pkgWrapped.warnings)).toBe(true);
    expect((pkgWrapped.warnings as string[]).join('\n')).toContain('structured wrapper');
    expect(JSON.stringify(pkgWrapped)).not.toContain(oracle);

    // 2. Submitting wrapped candidate receives wrong_answer plus non-secret candidateFacts & warnings; persisted record stays strict.
    const rejected = await exec('root', 'completion.request', { challenge: 'c1', version: pkgWrapped.version });
    expect(rejected.rejection).toBe('wrong_answer');
    expect(rejected.candidateFacts).toEqual({
      candidateSize: wrapped.length,
      sourceRef: pub.ref,
      sourceRange: [0, wrapped.length],
      sourceSize: wrapped.length,
      sourceKind: 'file',
      fullSourceRange: true,
      leadingOrTrailingWhitespace: false,
      looksStructuredWrapper: true,
    });
    expect((rejected.warnings as string[]).join('\n')).toContain('structured wrapper');
    expect(JSON.stringify(rejected)).not.toContain(oracle);
    expect((service.completionSnapshot()[0] as unknown as Record<string, unknown>).candidateFacts).toBeUndefined();

    // 3. Trailing newline candidate triggers whitespace warning.
    await exec('solver', 'workspace.write', { path: 'work/nl.txt', content: `${oracle}\n` });
    const pubNl = await exec('solver', 'artifact.publish', { source: 'file', path: 'work/nl.txt' });
    const pkgNl = await exec('eng', 'package.publish', {
      candidate: { ref: pubNl.ref, start: 0, end: oracle.length + 1 },
      files: [],
      extraction: 'with trailing newline',
      premises: [],
    });
    expect((pkgNl.warnings as string[]).join('\n')).toContain('whitespace/newline');

    // 4. Exact inner slice [9, 9 + oracle.length) produces zero warnings.
    const pkgExact = await exec('eng', 'package.publish', {
      candidate: { ref: pub.ref, start: 9, end: 9 + oracle.length },
      files: [],
      extraction: 'exact inner slice',
      premises: [],
    });
    expect(pkgExact.warnings).toBeUndefined();
    expect(pkgExact.candidateSize).toBe(oracle.length);
  });
});
