// Credential and production-source boundaries: the environment handed to the managed Pi Worker process carries no
// secrets, the secret scanner's current reach, and retired solver pipelines stay out of the sources.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { containsSecret, safeEnvironment } from '../../packages/policy/src/index.js';

describe('policy environment', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('passes ordinary extra keys through and does not inherit other host variables', () => {
    vi.stubEnv('OPENAI_API_KEY', 'synthetic');
    vi.stubEnv('CTF_UNRELATED_VALUE', 'synthetic');
    const env = safeEnvironment({ A_VALID_PATH: '/tmp' });
    expect(env['A_VALID_PATH']).toBe('/tmp');
    expect(Object.keys(env).sort()).toEqual(['A_VALID_PATH', 'HOME', 'LANG', 'PATH', 'TZ']);
  });

  it.each(['PLATFORM_TOKEN', 'CLIENT_SECRET', 'API_KEY', 'api-key', 'APIKEY', 'AWS_CREDENTIAL_FILE', 'DB_PASSWORD', 'PLATFORM_URL'])(
    'rejects the secret-like extra key %s', key => {
      expect(() => safeEnvironment({ [key]: 'synthetic' })).toThrow(`secret-like environment key rejected: ${key}`);
    });

  it.each(['OPENAI_API_KEY=bad', 'ANTHROPIC_API_KEY=bad', 'AWS_SECRET_ACCESS_KEY=bad', ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ')])(
    'rejects the secret value %s under an ordinary key', value => {
      expect(() => safeEnvironment({ A_VALID_PATH: value })).toThrow('secret-like environment value rejected: A_VALID_PATH');
    });

  it('scans nested object and array values down to depth 8, ignoring keys and non-strings', () => {
    const nest = (levels: number): unknown => levels === 0 ? 'AWS_SECRET_ACCESS_KEY=bad' : { inner: nest(levels - 1) };
    expect(containsSecret({ nested: ['AWS_SECRET_ACCESS_KEY=bad'] })).toBe(true);
    expect(containsSecret(nest(8))).toBe(true);
    expect(containsSecret(nest(9))).toBe(false);
    expect(containsSecret({ OPENAI_API_KEY: 'synthetic', count: 1, flag: true, empty: null })).toBe(false);
  });
});

describe('retired production boundaries', () => {
  it('keeps retired implementations and test-only legacy imports out of production sources', async () => {
    async function inspect(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await inspect(path);
        else if (entry.isFile() && path.endsWith('.ts')) {
          const source = await readFile(path, 'utf8');
          expect(source, path).not.toMatch(/\b(?:class|const)\s+(?:SolverSupervisor|ScriptedSolverModel|OpenAICompatibleModel|AnthropicCompatibleModel|SolverLoop|ProviderSolverDriver|SolverActionSchema)\b/);
          expect(source, path).not.toMatch(/(?:from\s*|import\s*\()\s*['"][^'"]*(?:archive\/|legacy\/|solver-loop-fixtures)/);
        }
      }
    }
    await inspect(resolve('apps'));
    await inspect(resolve('packages'));
    await inspect(resolve('tests'));
  });

  it('does not auto-load the retired pentest agent workflow', async () => {
    const entries = await readdir(resolve('.opencode/agents')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of ['pentest-root.md', 'recon-agent.md', 'browser-pentest-agent.md', 'report-agent.md']) {
      expect(entries).not.toContain(name);
    }
  });
});
