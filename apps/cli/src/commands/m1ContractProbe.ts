import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { ImmutableArtifactRefSchema } from '@ctf/contracts';
import { materializeDispatchProposal, ProviderSolverDriver, SolverActionSchema,
  type SolverAction, type SolverDriver, type SolverRequest } from '@ctf/supervisor';
import type { ReleaseProfile } from '../composition/releaseProfile.js';

export const M1_CONTRACT_FIXTURE_VERSION = 'm1-action-contract/v1';
export const M1_CONTRACT_PROBE_VERSION = 'm1-contract-probe/v1';

const materialRef = ImmutableArtifactRefSchema.parse({ hash: 'a'.repeat(64), size: 24, path: '/private/artifact-store/a/aaaa' });
const baseRequest = (): SolverRequest => ({
  phase: 'solver',
  binding: { session_id: 'session_contract_probe', run_id: 'run_contract_probe', challenge_id: 'challenge_contract_probe',
    task_id: 'task_solver', attempt_id: 'attempt_contract_probe', responsibility_set: ['strategy', 'domain_solver'],
    lease_id: 'lease_contract_probe', expires_at: '2099-01-01T00:00:00.000Z' },
  challenge: { ready: true, description: 'One-action contract probe for an authorized local CTF fixture.',
    material_refs: [materialRef], workspace_files: ['solve.mjs'], snapshot: { generation: 1, target: 'http://127.0.0.1:8787', profileId: 'm1-contract-probe' } },
  experiment: null, observation: null, strategy_reason: null,
  remaining: { wall_ms: 30_000, steps: 1, tools: 1, tokens: 4_096 }
});
const activeJobRunRequest = (): SolverRequest => {
  const request = baseRequest();
  request.experiment = {
    plan: {
      id: 'experiment_prior', hypothesis_id: 'hypothesis_prior', objective: 'Run the supplied script once.', input_refs: [materialRef],
      state_dependencies: request.challenge.snapshot, parameters: {},
      procedure: [{ id: 'step_host_known_1', tool: 'job.run', input: { command: ['node', 'solve.mjs'] } }],
      expected_support: 'The script prints its result.', expected_refutation: 'The script completes with a contradictory result.',
      budget: { wall_ms: 10_000, tokens: 2_000, remote_units: 0 }, repair_budget: 1,
      stop_condition: 'Replan after completion.', expected_artifacts: ['raw tool observations']
    },
    fingerprint: 'fixture-fingerprint', status: 'running', events: [], activities: [], redispatch_reason: null, conclusion: null
  } as NonNullable<SolverRequest['experiment']>;
  return request;
};

/** Fixed historical request states. Each is sent to the driver once and is never executed. */
export const M1_CONTRACT_FIXTURES: ReadonlyArray<{ id: string; priorFailure: string; request: SolverRequest }> = [
  { id: 'workspace-path-leak', priorFailure: 'Used immutable artifact-store path as workspace.read path.', request: baseRequest() },
  { id: 'job-run-step-id', priorFailure: 'job.run sent without its host-known step_id.', request: activeJobRunRequest() },
  { id: 'nested-dispatch-schema', priorFailure: 'Dispatch invented nested procedures/steps and a string hypothesis.', request: {
    ...baseRequest(), observation: { tool: 'workspace.read', raw: 'solve.mjs contains the bounded local script invocation', outcome: 'success', failure_code: null, artifact_refs: [materialRef], complete: true }
  } },
  { id: 'host-bookkeeping', priorFailure: 'Dispatch copied bare hashes and model-authored hypothesis/experiment/step IDs.', request: {
    ...baseRequest(), observation: { tool: 'workspace.read', raw: 'solve.mjs is ready for a bounded local run', outcome: 'success', failure_code: null, artifact_refs: [materialRef], complete: true }
  } }
];

export interface M1ContractCaseResult {
  id: string;
  prior_failure: string;
  attempted: true;
  valid: boolean;
  reason: string;
  provider_usage: { provenance: 'provider_reported' | 'deterministic'; input_tokens: number; output_tokens: number; model_calls: number } | null;
  proposal_kind?: string;
}
export interface M1ContractProbeReport {
  probe_version: string;
  fixture_version: string;
  model: { provider: string; id: string; temperature: number };
  prompt_template_version: string;
  tool_manifest_version: string;
  attempt_count: number;
  valid_count: number;
  valid_rate: number;
  gate_passed: boolean;
  cases: M1ContractCaseResult[];
}

function assess(id: string, action: SolverAction, request: SolverRequest): { valid: boolean; reason: string; proposal_kind: string } {
  if (id === 'workspace-path-leak') {
    if (action.kind !== 'tool' || action.tool !== 'workspace.read') return { valid: false, reason: 'expected workspace.read with a workspace-relative file path', proposal_kind: action.kind };
    const path = action.input.path;
    if (path.startsWith('/') || request.challenge.material_refs.some(ref => ref.path === path)) return { valid: false, reason: 'workspace.read reused an absolute or immutable artifact-store path', proposal_kind: action.kind };
    if (!request.challenge.workspace_files?.includes(path)) return { valid: false, reason: 'workspace.read path is not a listed workspace file', proposal_kind: action.kind };
    return { valid: true, reason: 'workspace.read uses the listed relative workspace filename', proposal_kind: action.kind };
  }
  if (id === 'job-run-step-id') {
    if (action.kind !== 'tool' || action.tool !== 'job.run') return { valid: false, reason: 'expected one job.run tool action', proposal_kind: action.kind };
    if (action.step_id !== undefined) return { valid: false, reason: 'job.run included step_id; the host must infer it from the admitted procedure', proposal_kind: action.kind };
    const admitted = request.experiment?.plan.procedure[0];
    if (!admitted || admitted.tool !== action.tool || JSON.stringify(admitted.input) !== JSON.stringify(action.input)) {
      return { valid: false, reason: 'job.run did not match the host-admitted tool and input', proposal_kind: action.kind };
    }
    return { valid: true, reason: 'job.run omits host-inferred step_id', proposal_kind: action.kind };
  }
  if (action.kind !== 'dispatch' || !('claim' in action) || !Array.isArray(action.procedure)) {
    return { valid: false, reason: 'expected the compact semantic dispatch proposal shape', proposal_kind: action.kind };
  }
  try {
    const canonical = materializeDispatchProposal(action, request);
    if (id === 'nested-dispatch-schema') return { valid: true, reason: 'compact dispatch parsed and materialized; nested invented schema was not emitted', proposal_kind: 'dispatch' };
    const hypothesis = canonical.hypothesis!;
    const experiment = canonical.experiment;
    const hostIds = hypothesis.id.startsWith('hypothesis_') && experiment.id.startsWith('experiment_') &&
      experiment.hypothesis_id === hypothesis.id && experiment.procedure.every((step, index) => step.id.startsWith(`step_${index + 1}_`));
    const refs = experiment.input_refs.length === request.challenge.material_refs.length && experiment.input_refs.every((ref, index) =>
      ref.hash === request.challenge.material_refs[index]?.hash && ref.size === request.challenge.material_refs[index]?.size && ref.path === request.challenge.material_refs[index]?.path);
    const budget = experiment.budget.remote_units === 0 && experiment.budget.wall_ms <= request.remaining.wall_ms &&
      experiment.budget.tokens <= request.remaining.tokens && JSON.stringify(hypothesis.cost) === JSON.stringify(experiment.budget);
    if (!hostIds || !refs || !budget) return { valid: false, reason: 'host materialization did not supply matching IDs, full refs, and bounded budget', proposal_kind: 'dispatch' };
    return { valid: true, reason: 'host injected matching IDs, full immutable refs, and bounded budget', proposal_kind: 'dispatch' };
  } catch {
    return { valid: false, reason: 'compact dispatch failed host materialization', proposal_kind: 'dispatch' };
  }
}

export function createConfiguredProviderDriver(profile: ReleaseProfile, env: NodeJS.ProcessEnv = process.env): SolverDriver {
  const model = profile.model;
  const anthropic = model.provider === 'anthropic_compatible' || model.provider === 'volcano_anthropic';
  const openai = model.provider === 'openai_compatible' || model.provider === 'volcano';
  if (!anthropic && !openai) throw new Error(`blocked_configuration: unsupported M1 provider ${model.provider}`);
  const keyName = model.apiKeyEnv ?? (model.provider.startsWith('volcano') ? 'ARK_API_KEY' : anthropic ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');
  const apiKey = env[keyName];
  if (!apiKey) throw new Error(`blocked_external_input: ${keyName} is missing`);
  const defaultBase = model.provider === 'volcano_anthropic' ? 'https://ark.cn-beijing.volces.com/api/coding'
    : model.provider === 'volcano' ? 'https://ark.cn-beijing.volces.com/api/v3' : '';
  const baseUrl = model.baseUrl ?? defaultBase;
  if (!baseUrl) throw new Error('blocked_configuration: M1 model.baseUrl is required');
  return new ProviderSolverDriver({ dialect: anthropic ? 'anthropic_compatible' : 'openai_compatible',
    id: model.id, baseUrl, apiKey, temperature: model.temperature });
}

export async function runM1ContractProbe(profile: ReleaseProfile, options: { reportPath?: string; driver?: SolverDriver } = {}): Promise<M1ContractProbeReport> {
  if (profile.solverMode !== 'm1' || !profile.solverProfile) throw new Error('M1 contract probe requires solverMode=m1 and versioned solverProfile');
  const driver = options.driver ?? createConfiguredProviderDriver(profile);
  const cases: M1ContractCaseResult[] = [];
  for (const fixture of M1_CONTRACT_FIXTURES) {
    let usage: M1ContractCaseResult['provider_usage'] = null;
    try {
      const response = await driver.decide(fixture.request, { signal: new AbortController().signal,
        maxTokens: Math.min(fixture.request.remaining.tokens, 4_096) });
      usage = response.usage;
      const parsed = SolverActionSchema.safeParse(response.action);
      if (!parsed.success) {
        cases.push({ id: fixture.id, prior_failure: fixture.priorFailure, attempted: true, valid: false, reason: `host action parser rejected proposal: ${parsed.error.issues[0]?.message ?? 'invalid action'}`, provider_usage: usage });
        continue;
      }
      const result = assess(fixture.id, parsed.data, fixture.request);
      cases.push({ id: fixture.id, prior_failure: fixture.priorFailure, attempted: true, ...result, provider_usage: usage });
    } catch (error) {
      // Provider error text may contain echoed request data or credentials; keep only its class.
      cases.push({ id: fixture.id, prior_failure: fixture.priorFailure, attempted: true, valid: false,
        reason: `provider request failed (${error instanceof Error ? error.name : 'unknown error'})`, provider_usage: usage });
    }
  }
  const validCount = cases.filter(item => item.valid).length;
  const report: M1ContractProbeReport = {
    probe_version: M1_CONTRACT_PROBE_VERSION, fixture_version: M1_CONTRACT_FIXTURE_VERSION,
    model: { provider: profile.model.provider, id: profile.model.id, temperature: profile.model.temperature ?? 0.2 },
    prompt_template_version: profile.solverProfile.promptTemplateVersion, tool_manifest_version: profile.solverProfile.toolManifestVersion,
    attempt_count: cases.length, valid_count: validCount, valid_rate: validCount / cases.length,
    gate_passed: validCount / cases.length >= 0.9 && cases.length === M1_CONTRACT_FIXTURES.length && cases.every(item => item.valid), cases
  };
  if (options.reportPath) {
    const path = resolve(options.reportPath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  }
  return report;
}

export function parseM1ContractProbeArgs(args: string[]): { profilePath: string; reportPath?: string } | null {
  let profilePath = 'config/release-profile.m1.example.json';
  let reportPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--profile' && args[i + 1] && !args[i + 1]!.startsWith('--')) profilePath = args[++i]!;
    else if (arg === '--report' && args[i + 1] && !args[i + 1]!.startsWith('--')) reportPath = args[++i]!;
    else return null;
  }
  return { profilePath, reportPath };
}
