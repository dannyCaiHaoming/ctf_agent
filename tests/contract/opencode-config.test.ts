import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadOpenCodeConfig } from '../../packages/opencode-bridge/src/server.js';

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
  const config = JSON.parse(await readFile(new URL('opencode.json', product), 'utf8'));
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
  expect(Object.keys(config.agent).filter(role => config.agent[role]?.disable !== true).sort()).toEqual(Object.keys(active).sort());
  expect(Object.keys(config.agent).filter(role => config.agent[role]?.disable === true).sort()).toEqual([...builtins, ...disabled].sort());
  for (const role of disabled) {
    expect(config.agent[role]?.disable).toBe(true);
    expect(await mode(role)).toBe('subagent');
  }
  expect(await mode('coordinator')).toBe('primary');
  for (const [role, tools] of Object.entries(active)) {
    expect(config.agent[role].disable).not.toBe(true);
    if (role !== 'coordinator') expect(await mode(role)).toBe('subagent');
    const permission = config.agent[role].permission;
    expect(permission['*']).toBe('deny');
    expect(permission.doom_loop).toBe('allow');
    expect(Object.keys(permission).filter(k => k.startsWith('ctf_') && permission[k] === 'allow').sort()).toEqual([...tools].sort());
    expect(permission.task ?? permission['*']).toBe(role === 'coordinator' ? 'allow' : 'deny');
  }
  // V14: the opt-in static-analyst reads only. Exact map, so any added grant fails here.
  const analyst = ['ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_diff', 'ctf_artifact_read', ...experience];
  expect(config.agent['static-analyst']).toEqual({ disable: true, permission: { '*': 'deny', ...Object.fromEntries(['doom_loop', 'read', 'skill', ...analyst].map(k => [k, 'allow'])) } });
  expect(config.agent.engineer.permission.ctf_http_request).toBeUndefined();
  expect(config.agent.verifier.permission.ctf_http_request).toBeUndefined();
  for (const tool of ['ctf_completion_request', 'ctf_verification_report', 'ctf_package_prepare']) expect(config.agent['domain-solver'].permission[tool]).toBeUndefined();
  for (const key of ['provider', 'model', 'small_model', 'plugin', 'default_agent']) expect(config).not.toHaveProperty(key);
  expect(config.permission['*']).toBe('deny');
  expect(config.permission.doom_loop).toBe('allow');
  const assertNoAsk = (value: unknown): void => {
    expect(value).not.toBe('ask');
    if (value && typeof value === 'object') Object.values(value).forEach(assertNoAsk);
  };
  assertNoAsk(config.permission);
  assertNoAsk(config.agent);
});

it('product assets set no per-role model; role model overrides come only from the runtime config', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const product = new URL('../../product/opencode/', import.meta.url);
  const config = JSON.parse(await readFile(new URL('opencode.json', product), 'utf8'));
  for (const [role, entry] of Object.entries(config.agent as Record<string, Record<string, unknown>>)) {
    expect(entry, role).not.toHaveProperty('model');
  }
  const files = (await readdir(new URL('agents/', product))).filter(name => name.endsWith('.md'));
  expect(files.length).toBeGreaterThan(0);
  for (const name of files) {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(await readFile(new URL(`agents/${name}`, product), 'utf8'))?.[1] ?? '';
    expect(frontmatter, name).not.toMatch(/^model\s*:/m);
  }
});
