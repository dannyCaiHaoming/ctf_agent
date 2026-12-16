import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createCtfAgentHooks, managedToolId } from '../../apps/opencode-plugin/src/index.js';

// MVP-2 #1: managed tool descriptions are a per-call resident cost. Lock the byte budget and the
// refusal/safety wording that must survive any further trimming.
const DESCRIBED_TOOLS = [
  'recon.note', 'recon.read', 'experience.search', 'experience.read', 'progress.read', 'progress.note',
  'completion.request', 'verification.report', 'verification.read', 'package.prepare', 'challenge.assign',
  'package.publish', 'package.read', 'artifact.publish', 'artifact.read',
  'workspace.list', 'workspace.read', 'workspace.view', 'workspace.search', 'workspace.diff', 'workspace.write',
  'job.run', 'http.request', 'http.batch', 'callback.create', 'callback.poll', 'callback.close',
  'challenge.list', 'challenge.read'
] as const;
const TOTAL_MIN_BYTES = 6_000;
const TOTAL_MAX_BYTES = 11_264;
const DOMAIN_SOLVER_MAX_BYTES = 6_800;
const FALLBACK_PREFIX = 'CTF managed ';

const hooks = createCtfAgentHooks({ controlUrl: 'http://127.0.0.1:43210/control',
  controlToken: 'bridge-test-token-that-is-long-enough-123', tools: [...DESCRIBED_TOOLS] });
const description = (name: string) =>
  (hooks.tool as Record<string, { description: string } | undefined>)[managedToolId(name)]?.description ?? '';
const bytes = (name: string) => Buffer.byteLength(description(name), 'utf8');

describe('MVP-2 #1 plugin tool description budget', () => {
  it('registers all 29 described managed tools with their own nonempty description', () => {
    expect(DESCRIBED_TOOLS).toHaveLength(29);
    for (const name of DESCRIBED_TOOLS) {
      expect(description(name), name).not.toBe('');
      expect(description(name).startsWith(FALLBACK_PREFIX), name).toBe(false);
    }
  });

  it('keeps the total description size within the trimmed band', () => {
    const total = DESCRIBED_TOOLS.reduce((sum, name) => sum + bytes(name), 0);
    expect(total).toBeGreaterThanOrEqual(TOTAL_MIN_BYTES);
    expect(total).toBeLessThanOrEqual(TOTAL_MAX_BYTES);
  });

  it('keeps the domain-solver active tool descriptions within budget', async () => {
    const config = JSON.parse(await readFile(new URL('../../product/opencode/opencode.json', import.meta.url), 'utf8')) as
      { agent: Record<string, { permission?: Record<string, string> }> };
    const permission = config.agent['domain-solver']?.permission ?? {};
    const active = DESCRIBED_TOOLS.filter(name => permission[managedToolId(name)] === 'allow');
    expect(active.length).toBeGreaterThan(0);
    const total = active.reduce((sum, name) => sum + bytes(name), 0);
    expect(total).toBeLessThanOrEqual(DOMAIN_SOLVER_MAX_BYTES);
  });

  it('drops the stale Recon-only workbook guidance', () => {
    for (const name of DESCRIBED_TOOLS) expect(description(name), name).not.toContain('Recon only:');
  });

  it('keeps the base job.run description free of the image-only inventory hint', () => {
    expect(description('job.run')).not.toContain('inventory');
  });

  it('keeps refusal, safety and boundary wording', () => {
    const required: Record<string, string[]> = {
      'completion.request': ['verification required', 'wrong_answer', 'no blind resend'],
      'verification.report': ['no blind resend', 'Not solved', 'inconclusive'],
      'artifact.publish': ['no blind resend', 'Not candidate registration, verified or solved'],
      'artifact.read': ['ref-looking', 'refused', 'nextCursor'],
      'workspace.view': ['UNTRUSTED', 'not verified or solved'],
      'http.request': ['use_cookies', 'body_path', 'mutually exclusive', 'authorized'],
      'callback.create': ['http_response', 'no redirects', 'unconfigured/prohibited'],
      'callback.poll': ['UNTRUSTED', 'proof of solved'],
      'progress.note': ['cannot mark solved', 'harness_contract', 'reviewed_ids', 'required_checks'],
      'progress.read': ['sanitized', 'not a dead-loop verdict', 'never busy-poll'],
      'recon.note': ['at most 300 characters', 'at most 200 characters', 'supersedes', 'premises', 'No secrets'],
      'recon.read': ['next_cursor', 'not Verifier'],
      'challenge.assign': ['A prompt is not authorization', 'At most one pending or running domain-solver per challenge'],
      'job.run': ['Job cwd is work/', 'read-only', 'argv has no shell', 'not complete evidence']
    };
    for (const [name, phrases] of Object.entries(required))
      for (const phrase of phrases) expect(description(name), `${name}: ${phrase}`).toContain(phrase);
  });

  it('http.batch lists exactly its own item fields, the shared timeout and independent failures', () => {
    const text = description('http.batch');
    const batch = (hooks.tool as unknown as Record<string, { args: { requests: { element: { shape: Record<string, unknown> } } } }>)[managedToolId('http.batch')]!;
    const listed = /Item fields: ([^.]+)\./.exec(text)?.[1]?.split(', ') ?? [];
    expect([...listed].sort()).toEqual(Object.keys(batch.args.requests.element.shape).sort());
    for (const phrase of ['Send 2-8 managed requests concurrently', 'timeout_ms is one shared budget (default 15000, max 60000)', 'failures do not cancel others']) expect(text).toContain(phrase);
    // An item is not a full http.request: no own timeout, no body pacing, no inherited rules.
    for (const phrase of ['body_pacing', 'http.request fields', 'per item', 'per-item']) expect(text).not.toContain(phrase);
    expect(listed).not.toContain('timeout_ms');
    expect(bytes('http.batch')).toBeLessThanOrEqual(294);
  });
});
