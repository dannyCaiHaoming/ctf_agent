import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadOpenCodeConfig } from '../../packages/opencode-bridge/src/server.js';
import { assertV2ConfigStrict } from '../../packages/opencode-bridge/src/v2-config.js';
import { agentDisabled, agentManagedTools, agentPermission, readProductConfig, ruleEffect } from './helpers/v2-plugin-test-harness.js';

describe('OpenCode solve configuration admission', () => {
  it('rejects plaintext credentials and uninstalled provider adapters before server startup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'opencode-config-'));
    const path = join(root, 'opencode.json');
    try {
      await writeFile(path, JSON.stringify({ model: 'local/model', provider: { local: {
        npm: '@ai-sdk/openai-compatible', options: { apiKey: 'must-never-be-loaded-as-plaintext' }
      } } }));
      await expect(loadOpenCodeConfig(path)).rejects.toThrow(/env reference/);
      await writeFile(path, JSON.stringify({ model: 'local/model', provider: { local: { npm: 'uninstalled-adapter' } } }));
      await expect(loadOpenCodeConfig(path)).rejects.toThrow(/preinstalled/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

it('enables exactly 1 primary + 3 subagent product roles with fixed permissions and disables the 5 redundant roles and the opt-in static-analyst', async () => {
  const { readFile } = await import('node:fs/promises');
  const product = new URL('../../product/opencode/', import.meta.url);
  const config = readProductConfig();
  const mode = async (role: string) => /^---\r?\n[\s\S]*?^mode:\s*(\S+)\s*$[\s\S]*?^---/m.exec(await readFile(new URL(`agents/${role}.md`, product), 'utf8'))?.[1];
  const workspace = ['ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_diff', 'ctf_workspace_write'];
  const jobs = ['ctf_job_run', 'ctf_job_read', 'ctf_job_cancel'];
  const artifacts = ['ctf_artifact_publish', 'ctf_artifact_read'];
  const experience = ['ctf_experience_search', 'ctf_experience_read'];
  const active: Record<string, string[]> = {
    coordinator: ['ctf_challenge_assign', 'ctf_challenge_unassign', 'ctf_task_stop', 'ctf_verification_read', 'ctf_completion_request', 'ctf_progress_read', 'ctf_progress_note', 'ctf_recon_note'],
    // V4 §2.1: the Domain Solver packages its own exact candidate; engineer is disabled.
    'domain-solver': [...workspace, ...jobs, ...artifacts, 'ctf_package_publish', 'ctf_package_read', 'ctf_http_request', 'ctf_http_batch', 'ctf_callback_create', 'ctf_callback_poll', 'ctf_callback_close', ...experience, 'ctf_recon_read', 'ctf_recon_note'],
    verifier: [...workspace, ...jobs, 'ctf_artifact_read', 'ctf_package_read', 'ctf_package_prepare', 'ctf_verification_report'],
    // V8 §2.4: the run-scoped Recovery Critic additionally reads sanitized, published artifacts of this run.
    'recovery-critic': ['ctf_progress_read', 'ctf_progress_note', 'ctf_artifact_read']
  };
  const disabled = ['intake', 'recon', 'reference', 'strategy', 'engineer', 'static-analyst'];
  const builtins = ['build', 'plan', 'general', 'explore', 'title', 'summary', 'compaction'];
  const roles = Object.keys(config.agents);
  expect(roles.filter(role => !agentDisabled(config, role)).sort()).toEqual(Object.keys(active).sort());
  expect(roles.filter(role => agentDisabled(config, role)).sort()).toEqual([...builtins, ...disabled].sort());
  for (const role of builtins) expect(config.agents[role]).toEqual({ disabled: true });
  for (const role of disabled) {
    expect(config.agents[role]?.disabled).toBe(true);
    expect(await mode(role)).toBe('subagent');
  }
  expect(await mode('coordinator')).toBe('primary');
  for (const [role, tools] of Object.entries(active)) {
    expect(config.agents[role]!.disabled).not.toBe(true);
    if (role !== 'coordinator') expect(await mode(role)).toBe('subagent');
    const rules = config.agents[role]!.permissions!;
    expect(rules[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
    expect(agentPermission(config, role, 'doom_loop')).toBe('allow');
    expect(agentPermission(config, role, 'some_unlisted_tool')).toBe('deny');
    expect(agentManagedTools(config, role)).toEqual([...tools].sort());
    // v2 dispatch is the native `subagent` tool; only the Coordinator may dispatch (v1 `task` is denied everywhere).
    expect(agentPermission(config, role, 'subagent')).toBe(role === 'coordinator' ? 'allow' : 'deny');
    expect(agentPermission(config, role, 'task')).toBe('deny');
  }
  // V14: the opt-in static-analyst reads only. Exact rule list, so any added grant fails here.
  const analyst = ['ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_diff', 'ctf_artifact_read', ...experience];
  expect(config.agents['static-analyst']).toEqual({ disabled: true, permissions: [{ action: '*', resource: '*', effect: 'deny' },
    ...['doom_loop', 'read', 'skill', ...analyst].map(action => ({ action, resource: '*', effect: 'allow' }))] });
  expect(agentPermission(config, 'engineer', 'ctf_http_request')).toBe('deny');
  expect(agentPermission(config, 'verifier', 'ctf_http_request')).toBe('deny');
  for (const tool of ['ctf_completion_request', 'ctf_verification_report', 'ctf_package_prepare']) expect(agentPermission(config, 'domain-solver', tool)).toBe('deny');
  for (const key of ['provider', 'providers', 'model', 'small_model', 'plugin', 'plugins', 'default_agent', 'skills', 'policies', 'agent', 'permission']) expect(config).not.toHaveProperty(key);
  expect(config.permissions[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
  expect(ruleEffect(config.permissions, 'doom_loop')).toBe('allow');
  expect(ruleEffect(config.permissions, 'subagent')).toBe('deny');
  const assertNoAsk = (value: unknown): void => {
    expect(value).not.toBe('ask');
    if (value && typeof value === 'object') Object.values(value).forEach(assertNoAsk);
  };
  assertNoAsk(config.permissions);
  assertNoAsk(config.agents);
  // The product file is a native v2.5.1 Config (strict keys), the launcher only adds runtime sections.
  expect(() => assertV2ConfigStrict(config)).not.toThrow();
});

it('product assets set no per-role model; role model overrides come only from the runtime config', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const product = new URL('../../product/opencode/', import.meta.url);
  const config = readProductConfig();
  for (const [role, entry] of Object.entries(config.agents)) {
    expect(entry, role).not.toHaveProperty('model');
  }
  const files = (await readdir(new URL('agents/', product))).filter(name => name.endsWith('.md'));
  expect(files.length).toBeGreaterThan(0);
  for (const name of files) {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(await readFile(new URL(`agents/${name}`, product), 'utf8'))?.[1] ?? '';
    expect(frontmatter, name).not.toMatch(/^model\s*:/m);
  }
});
