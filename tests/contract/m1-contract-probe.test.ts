import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { M1_CONTRACT_FIXTURES, parseM1ContractProbeArgs, runM1ContractProbe } from '../../apps/cli/src/commands/m1ContractProbe.js';
import type { ReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import type { SolverAction, SolverDriver } from '@ctf/supervisor';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))));

const profile: ReleaseProfile = {
  profileId: 'probe-test', solverMode: 'm1',
  solverProfile: { promptTemplateVersion: 'solver-action-json/v6', toolManifestVersion: 'm1-tools/v2' },
  model: { provider: 'openai_compatible', id: 'fake-model', baseUrl: 'http://127.0.0.1:1', temperature: 0.2 },
  reference: { enabled: true }, budget: { wallClockMs: 1000, maxSteps: 1, maxToolJobs: 1, maxObservableTokens: 1000 }, os: { platform: 'macos' }
};

const dispatch: SolverAction = {
  kind: 'dispatch', claim: 'The local parser accepts the intended input.', falsifier: 'The parser rejects the input.',
  expected_observation: 'The script prints a result.', minimal_experiment: 'Run the supplied local script.',
  procedure: [{ tool: 'job.run', input: { command: ['node', 'solve.mjs'] } }]
};
const actions: SolverAction[] = [
  { kind: 'tool', tool: 'workspace.read', input: { path: 'solve.mjs' } },
  { kind: 'tool', tool: 'job.run', input: { command: ['node', 'solve.mjs'] } },
  dispatch,
  dispatch
];

function fakeDriver(responses = actions): SolverDriver & { requests: number; maxTokens: number[] } {
  let index = 0;
  return {
    requests: 0,
    maxTokens: [],
    async decide(_request, control) {
      this.requests++;
      this.maxTokens.push(control.maxTokens);
      const action = responses[index++];
      if (!action) throw new Error('fake driver exhausted');
      return { action, usage: { provenance: 'provider_reported', input_tokens: 11, output_tokens: 7, model_calls: 1 } };
    }
  };
}

describe('M1 offline action-contract probe', () => {
  it('uses one driver call for each fixed historical case and never executes returned actions', async () => {
    const driver = fakeDriver();
    const report = await runM1ContractProbe(profile, { driver });
    expect(M1_CONTRACT_FIXTURES).toHaveLength(4);
    expect(driver.requests).toBe(4);
    expect(driver.maxTokens).toEqual([4096, 4096, 4096, 4096]);
    expect(M1_CONTRACT_FIXTURES.every(fixture => fixture.request.remaining.tokens <= 4096)).toBe(true);
    expect(report).toMatchObject({ attempt_count: 4, valid_count: 4, valid_rate: 1, gate_passed: true,
      prompt_template_version: 'solver-action-json/v6', tool_manifest_version: 'm1-tools/v2' });
    expect(report.cases.map(item => item.provider_usage?.model_calls)).toEqual([1, 1, 1, 1]);
    expect(report.cases.map(item => item.id)).toEqual(['workspace-path-leak', 'job-run-step-id', 'nested-dispatch-schema', 'host-bookkeeping']);
  });

  it('records invalid parser output and fails gate without retrying', async () => {
    const driver = fakeDriver([
      { kind: 'tool', tool: 'workspace.read', input: { path: '/private/artifact-store/a/aaaa' } } as unknown as SolverAction,
      ...actions.slice(1)
    ]);
    const report = await runM1ContractProbe(profile, { driver });
    expect(driver.requests).toBe(4);
    expect(report.cases[0]).toMatchObject({ valid: false, reason: expect.stringContaining('artifact-store path') });
    expect(report.gate_passed).toBe(false);
  });

  it('parses CLI flags and writes a credential-free JSON report', async () => {
    expect(parseM1ContractProbeArgs(['--profile', 'profile.json', '--report', 'out.json']))
      .toEqual({ profilePath: 'profile.json', reportPath: 'out.json' });
    expect(parseM1ContractProbeArgs(['--retry'])).toBeNull();
    const dir = await mkdtemp(join(tmpdir(), 'm1-contract-probe-')); dirs.push(dir);
    const reportPath = join(dir, 'nested', 'report.json');
    const report = await runM1ContractProbe(profile, { driver: fakeDriver(), reportPath });
    const stored = await readFile(reportPath, 'utf8');
    expect(JSON.parse(stored)).toEqual(report);
    expect(stored).not.toContain('apiKey');
    expect(stored).not.toContain('OPENAI_API_KEY');
  });
});
