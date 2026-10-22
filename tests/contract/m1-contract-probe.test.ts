import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { M1_CONTRACT_FIXTURES, parseM1ContractProbeArgs, runM1ContractProbe } from '../../apps/cli/src/commands/m1ContractProbe.js';
import type { ReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { ProviderPromptBudgetError, type SolverAction, type SolverDriver } from '@ctf/supervisor';
import { ProviderSolverDriver } from '../../packages/supervisor/src/provider-solver-driver.js';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))));

const profile: ReleaseProfile = {
  profileId: 'probe-test', solverMode: 'm1',
  solverProfile: { promptTemplateVersion: 'solver-action-json/v8', toolManifestVersion: 'm1-tools/v2' },
  model: { provider: 'openai_compatible', id: 'fake-model', baseUrl: 'http://127.0.0.1:1', temperature: 0.2 },
  reference: { enabled: true }, budget: { wallClockMs: 1000, maxSteps: 1, maxToolJobs: 1, maxObservableTokens: 1000 }, os: { platform: 'macos' }
};

const dispatch: SolverAction = {
  kind: 'dispatch', claim: 'The local parser accepts the intended input.', falsifier: 'The parser rejects the input.',
  expected_observation: 'The script prints a result.', expected_support: 'The output has the expected decoded form.',
  expected_refutation: 'The complete output is a contradictory value.', objective: 'Run the supplied local script.',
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
    expect(driver.maxTokens).toEqual([6144, 6144, 6144, 6144]);
    expect(M1_CONTRACT_FIXTURES.every(fixture => fixture.request.remaining.tokens <= 6144)).toBe(true);
    expect(report).toMatchObject({ attempt_count: 4, valid_count: 4, valid_rate: 1, gate_passed: true,
      provider_responses: 4, requests_not_sent: 0,
      prompt_template_version: 'solver-action-json/v8', tool_manifest_version: 'm1-tools/v2' });
    expect(report.cases.map(item => item.provider_usage?.model_calls)).toEqual([1, 1, 1, 1]);
    expect(report.cases.map(item => item.id)).toEqual(['workspace-path-leak', 'job-run-step-id', 'nested-dispatch-schema', 'host-bookkeeping']);
    expect(report.cases[3]?.observed_action).toEqual({ kind: 'dispatch', dispatch_procedure_tools: ['job.run'] });
    expect(M1_CONTRACT_FIXTURES[3]?.request.strategy_reason).toContain('one compact dispatch');
    expect(JSON.stringify(report)).not.toContain('The local parser accepts the intended input.');
  });

  it('counts a safe compact dispatch as avoiding the historical artifact-path leak', async () => {
    const report = await runM1ContractProbe(profile, { driver: fakeDriver([dispatch, ...actions.slice(1)]) });
    expect(report.cases[0]).toMatchObject({ valid: true,
      reason: 'selected a valid dispatch without reusing an artifact-store path as a workspace path',
      observed_action: { kind: 'dispatch', dispatch_procedure_tools: ['job.run'] } });
    expect(report.gate_passed).toBe(true);
  });

  it('admits the fixed requests while reserving prompt cost before output tokens', async () => {
    for (const fixture of M1_CONTRACT_FIXTURES) {
      let fetchCount = 0;
      let providerOutputLimit = 0;
      const driver = new ProviderSolverDriver({ dialect: 'anthropic_compatible', id: 'fake-model',
        baseUrl: 'https://example.invalid', apiKey: 'test-only', fetchImpl: async (_url, init) => {
          fetchCount++;
          providerOutputLimit = Number((JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens);
          return new Response(JSON.stringify({ content: [{ type: 'text', text: '{}' }],
            usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
        } });
      await driver.decide(fixture.request, { signal: new AbortController().signal, maxTokens: 6144 });
      expect(fetchCount).toBe(1);
      expect(providerOutputLimit).toBeGreaterThan(0);
      expect(providerOutputLimit).toBeLessThan(6144);
    }
  });

  it('records invalid parser output and fails gate without retrying', async () => {
    const driver = fakeDriver([
      { kind: 'tool', tool: 'workspace.read', input: { path: '/private/artifact-store/a/aaaa' } } as unknown as SolverAction,
      ...actions.slice(1)
    ]);
    const report = await runM1ContractProbe(profile, { driver });
    expect(driver.requests).toBe(4);
    expect(report.cases[0]).toMatchObject({ valid: false, reason: 'workspace.read path was absolute',
      observed_action: { kind: 'tool', tool: 'workspace.read', workspace_path_class: 'absolute' } });
    expect(report.gate_passed).toBe(false);
  });

  it('distinguishes local prompt-budget preflight failures from provider responses', async () => {
    const driver: SolverDriver = { async decide() { throw new ProviderPromptBudgetError(); } };
    const report = await runM1ContractProbe(profile, { driver });
    expect(report).toMatchObject({ attempt_count: 4, provider_responses: 0, requests_not_sent: 4, gate_passed: false });
    expect(report.cases.every(item => item.provider_request_state === 'not_sent' && item.provider_usage === null)).toBe(true);
  });

  it('records HTTP error responses as received without exposing provider error text', async () => {
    let fetchCount = 0;
    const driver = new ProviderSolverDriver({ dialect: 'anthropic_compatible', id: 'fake-model',
      baseUrl: 'https://example.invalid', apiKey: 'test-only', fetchImpl: async () => {
        fetchCount++;
        return new Response(JSON.stringify({ error: { message: 'private-provider-detail' } }), { status: 401 });
      } });
    const report = await runM1ContractProbe(profile, { driver });
    expect(fetchCount).toBe(4);
    expect(report).toMatchObject({ attempt_count: 4, provider_responses: 4, requests_not_sent: 0, gate_passed: false });
    expect(report.cases.every(item => item.provider_request_state === 'response_received' && item.provider_usage === null)).toBe(true);
    expect(JSON.stringify(report)).toContain('http_status, HTTP 401');
    expect(JSON.stringify(report)).not.toContain('private-provider-detail');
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

  it('aborts a stalled provider call and preserves an unknown in-flight result in the report', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'm1-contract-timeout-')); dirs.push(dir);
    const reportPath = join(dir, 'report.json');
    const signals: AbortSignal[] = [];
    const driver: SolverDriver = { async decide(_request, control) {
      signals.push(control.signal);
      return await new Promise(() => {});
    } };
    const report = await runM1ContractProbe(profile, { driver, reportPath, requestTimeoutMs: 5 });
    expect(signals).toHaveLength(4);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(report).toMatchObject({ complete: true, attempt_count: 4, expected_case_count: 4, gate_passed: false,
      valid_count: 0, valid_rate: 0 });
    expect(report.cases.every(item => item.provider_request_state === 'unknown' && item.reason.includes('outcome and usage are unknown'))).toBe(true);
    expect(JSON.parse(await readFile(reportPath, 'utf8'))).toEqual(report);
  });
});
