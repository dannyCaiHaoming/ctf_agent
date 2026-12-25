import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANAGED_TOOLS, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { MANAGED_TOOL_DESCRIPTIONS, MANAGED_TOOL_NAMES, STRICT_TOOLS, managedToolId } from '../../apps/opencode-plugin/src/index.js';
import * as EXPECTED from './helpers/contract-expectations.js';
import {
  DEFAULT_ROLE_EXTRA_FILE, DEFAULT_ROLE_FILES_MAX_BYTES, DESCRIBED_TOOLS, DESCRIPTION_BUDGET, GENERIC_DESCRIPTION_PREFIX, GENERIC_DESCRIPTION_TOOLS,
  MANAGED_TOOL_NAMES_EXPECTED, ROLE_FILE_MAX_BYTES, SLIMMED_ROLE_FILES, SLIMMED_ROLE_FILES_MAX_BYTES, STRICT_TOOLS_EXPECTED
} from './helpers/contract-expectations.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import {
  acceptsArgs, createPluginHarness, nestedShape, requiredKeys, schemaKeys
} from './helpers/v2-plugin-test-harness.js';
import { messageOf, buildControlService } from './helpers/control-service-harness.js';
import { internalsOf } from './helpers/control-service-internals.js';
import { descriptionViews, domainSolverAllowed, withFocus } from './helpers/tool-description-views.js';

// Tool contracts, plugin description budgets and role file ceilings (V17-P1). Merged from MVP-2 #1 (plugin descriptions), V4 (delivery
// descriptions and strictArgs), V14-1C (tool contract matrix and role files), V14-2A (plugin interface) and V15 group 7 (registry).
// Expected values come from helpers/contract-expectations.ts, never from the implementation. Loopback HTTP and short local node
// processes only; no model, no container.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONTROL = { controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123' };
/** One plugin with every managed tool; a description depends on no option but the tool inventory, which stays unset here. */
const plugin = createPluginHarness({ ...CONTROL, tools: [...MANAGED_TOOL_NAMES_EXPECTED] });
const { description, bytes, sumBytes } = descriptionViews(plugin);

/** Every rule needs one clause (split at `.` or `;`) that states all of its parts; wording, order and position stay free (V27 §3.4). */
const clausesWith = (text: string, parts: readonly RegExp[]) => text.split(/[.;]\s|[.;]$/).filter(clause => parts.every(part => part.test(clause)));
/**
 * What the Coordinator must learn from challenge.assign. V19 B3c pinned these as ten literal phrases; each entry is one of them, in the same order,
 * as the meaning it carried.
 */
const ASSIGN_RULES: Record<string, readonly RegExp[]> = {
  'every resume needs a new declaration': [/\bresume/i, /\bagain\b|\bre-?declare/i],
  'a verifier needs a version': [/\bverifier\b/i, /\bneeds?\b|\brequires?\b|\bmust\b/i, /\bversion\b/i],
  'focus_ids is optional, 1 to 12 workbook ids, and not for a verifier': [/\bfocus_ids\b/, /\boptional\b/i, /\b1\s*(?:-|to)\s*12\b/, /\b(?:not|never|except)\b[^,]*\bverifier\b/i],
  'the domain-solver publishes its own candidate package': [/\bdomain-solver\b/i, /\bpublish/i, /\bown\b/i, /\bcandidate package\b/i],
  'static-analyst is opt-in, read-only and may run in parallel': [/\bstatic-analyst\b/i, /\bopt-in\b/i, /\bread-only\b/i, /\bparallel\b/i],
  'an engineer only with an existing proposed candidate and when enabled': [/\bengineer\b/i, /\bonly\b/i, /\bproposed candidate\b/i, /\benabled\b/i],
  'investigation goes to the domain-solver because recon is off by default': [/\bdomain-solver\b/i, /\brecon\b/i, /\bdisabled\b/i, /\bdefault\b/i],
  'disabled roles are refused': [/\bdisabled\b/i, /\broles?\b/i, /\brefused?\b/i],
  'at most one pending or running domain-solver per challenge': [/\bat most one\b/i, /\bpending\b/i, /\brunning\b/i, /\bdomain-solver\b/i, /\bchallenge\b/i],
  'a prompt is not an authorization': [/\bprompt\b/i, /\bnot\b|\bnever\b/i, /\bauthoriz/i]
};

describe('contract-expectations: hand-written, frozen and independent', () => {
  it('the source loads no module, reads no file and parses nothing', () => {
    const source = readFileSync(join(REPO, 'tests', 'contract', 'helpers', 'contract-expectations.ts'), 'utf8');
    expect(source).not.toMatch(/^\s*import\b|\bimport\(|\brequire\(|readFile|JSON\.parse/m);
    expect(source).not.toMatch(/^\s*export\s+\*|\bfrom\s+['"]/m);
  });

  it('every exported table is frozen, and the tables agree with each other', () => {
    for (const [name, value] of Object.entries(EXPECTED)) if (typeof value === 'object') expect(Object.isFrozen(value), name).toBe(true);
    expect(MANAGED_TOOL_NAMES_EXPECTED).toHaveLength(33);
    expect([...MANAGED_TOOL_NAMES_EXPECTED]).toEqual([...MANAGED_TOOL_NAMES_EXPECTED].sort());
    expect(new Set(MANAGED_TOOL_NAMES_EXPECTED).size).toBe(33);
    expect(DESCRIBED_TOOLS).toHaveLength(29);
    expect(GENERIC_DESCRIPTION_TOOLS).toHaveLength(4);
    expect([...DESCRIBED_TOOLS, ...GENERIC_DESCRIPTION_TOOLS].sort()).toEqual([...MANAGED_TOOL_NAMES_EXPECTED]);
    for (const tool of STRICT_TOOLS_EXPECTED) expect(MANAGED_TOOL_NAMES_EXPECTED, tool).toContain(tool);
    // The two subtotals are the sums of their file ceilings: 3,000 + 4,500 + 4,000 + 3,500 = 15,000; + 3,039 = 18,039.
    const ceiling = (path: string) => ROLE_FILE_MAX_BYTES[path as keyof typeof ROLE_FILE_MAX_BYTES];
    expect(SLIMMED_ROLE_FILES.reduce((total, path) => total + ceiling(path), 0)).toBe(SLIMMED_ROLE_FILES_MAX_BYTES);
    expect(SLIMMED_ROLE_FILES_MAX_BYTES + ceiling(DEFAULT_ROLE_EXTRA_FILE)).toBe(DEFAULT_ROLE_FILES_MAX_BYTES);
    expect(Object.keys(ROLE_FILE_MAX_BYTES)).toHaveLength(6);
    expect(DESCRIPTION_BUDGET.describedTotalMinBytes).toBeLessThan(DESCRIPTION_BUDGET.describedTotalMaxBytes);
    expect(DESCRIPTION_BUDGET.domainSolverMaxBytes).toBeLessThan(DESCRIPTION_BUDGET.describedTotalMaxBytes);
  });
});

describe('managed tool registry and description budgets', () => {
  it('registers the exact 33 managed tools and keeps the 29 description budgets without raising limits', () => {
    expect([...MANAGED_TOOL_NAMES].sort()).toEqual([...MANAGED_TOOL_NAMES_EXPECTED]);
    expect(MANAGED_TOOL_NAMES).toHaveLength(33);
    expect([...STRICT_TOOLS].sort()).toEqual([...STRICT_TOOLS_EXPECTED]);
    expect(plugin.toolIds()).toEqual(MANAGED_TOOL_NAMES_EXPECTED.map(managedToolId).sort());
    for (const tool of STRICT_TOOLS) expect(plugin.toolIds(), tool).toContain(managedToolId(tool));
    expect(Object.keys(MANAGED_TOOL_DESCRIPTIONS).sort()).toEqual([...DESCRIBED_TOOLS].sort());
    expect(DESCRIBED_TOOLS).toHaveLength(29);
    for (const name of DESCRIBED_TOOLS) {
      expect(description(name), name).not.toBe('');
      expect(description(name).startsWith(GENERIC_DESCRIPTION_PREFIX), name).toBe(false);
    }
    const total = sumBytes(DESCRIBED_TOOLS);
    expect(total).toBeGreaterThanOrEqual(DESCRIPTION_BUDGET.describedTotalMinBytes);
    expect(total).toBeLessThanOrEqual(DESCRIPTION_BUDGET.describedTotalMaxBytes);
    const active = domainSolverAllowed();
    expect(active.length).toBeGreaterThan(0);
    expect(sumBytes(active)).toBeLessThanOrEqual(DESCRIPTION_BUDGET.domainSolverMaxBytes);
    // V4 dispatch-2 preview: the Solver set plus the two package tools. opencode-config.test.ts pins both in the exact Solver
    // permission set, so today this is the set above; kept so that the bound still holds if they ever leave that set.
    const preview = [...new Set([...active, 'package.publish', 'package.read'])];
    expect(preview).toContain('package.publish'); expect(preview).toContain('package.read');
    expect(sumBytes(preview)).toBeLessThanOrEqual(DESCRIPTION_BUDGET.domainSolverMaxBytes);
    expect(bytes('challenge.assign')).toBeLessThanOrEqual(DESCRIPTION_BUDGET.challengeAssignBytes);
    expect(bytes('http.batch')).toBeLessThanOrEqual(DESCRIPTION_BUDGET.httpBatchMaxBytes);
    for (const name of MANAGED_TOOL_NAMES_EXPECTED.filter(name => !(DESCRIBED_TOOLS as readonly string[]).includes(name))) {
      expect(description(name).startsWith(GENERIC_DESCRIPTION_PREFIX), name).toBe(true);
    }
    expect(MANAGED_TOOL_NAMES_EXPECTED.filter(name => !(DESCRIBED_TOOLS as readonly string[]).includes(name))).toEqual([...GENERIC_DESCRIPTION_TOOLS]);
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
      'callback.poll': ['UNTRUSTED', 'proof of solved', 'connection_in_progress', 'events_dropped', 'activeConnections', 'observedReturnPath', 'staticProtocolStallSignal'],
      'progress.note': ['cannot mark solved', 'harness_contract', 'reviewed_ids', 'required_checks'],
      'progress.read': ['sanitized', 'not a dead-loop verdict', 'never busy-poll'],
      'recon.note': ['at most 300 characters', 'at most 200 characters', 'supersedes', 'premises', 'No secrets'],
      'recon.read': ['next_cursor', 'not Verifier'],
      'job.run': ['Job cwd is work/', 'read-only', 'argv has no shell', 'not complete evidence']
    };
    for (const [name, phrases] of Object.entries(required))
      for (const phrase of phrases) expect(description(name), `${name}: ${phrase}`).toContain(phrase);
  });

  it('http.batch lists exactly its own item fields, the shared timeout and independent failures', () => {
    const text = description('http.batch');
    const listed = /Item fields: ([^.]+)\./.exec(text)?.[1]?.split(', ') ?? [];
    expect([...listed].sort()).toEqual(nestedShape('http.batch', ['requests', '[]']).keys);
    for (const phrase of ['Send 2-8 managed requests concurrently', 'timeout_ms is one shared budget (default 15000, max 60000)', 'failures do not cancel others']) expect(text).toContain(phrase);
    // An item is not a full http.request: no own timeout, no body pacing, no inherited rules.
    for (const phrase of ['body_pacing', 'http.request fields', 'per item', 'per-item']) expect(text).not.toContain(phrase);
    expect(listed).not.toContain('timeout_ms');
    expect(bytes('http.batch')).toBeLessThanOrEqual(DESCRIPTION_BUDGET.httpBatchMaxBytes);
  });

  it('describes the V4 delivery contract on the five changed tools', () => {
    expect(description('package.publish')).toContain('Domain Solver'); expect(description('package.publish')).toContain('omit start and end');
    expect(description('package.read')).toContain('verification_target');
    expect(clausesWith(description('challenge.assign'), ASSIGN_RULES['the domain-solver publishes its own candidate package']!)).not.toEqual([]);
    expect(description('verification.report')).toContain('reproduce'); expect(description('verification.report')).toContain('match:exact|trimmed|line');
    expect(description('completion.request')).toContain('>=2 remaining'); expect(description('completion.request')).toContain('run policy requiring verification');
  });

  it('plugin strictArgs refuse one-sided ranges and mixed comparison before the host sees them', async () => {
    const seen: unknown[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_u, init) => { seen.push(JSON.parse(String(init!.body))); return new Response(JSON.stringify({ result: {} }), { status: 200 }); });
    let seq = 0;
    const call = (tool: string, args: Record<string, unknown>) => plugin.toolBefore({ tool: managedToolId(tool), sessionID: 's', callID: `c-${++seq}`, input: args });
    try {
      await expect(call('package.publish', { candidate: { ref: 'r', start: 1 }, extraction: 'x' })).rejects.toThrow('denied: argument');
      await expect(call('verification.report', { judgment: 'verified', mode: 'reproduce', rationale: 'r', sourceFlow: 's', comparison: { evidence: 0, start: 0, end: 1, match: 'exact' } })).rejects.toThrow('denied: argument');
      await expect(call('verification.report', { judgment: 'verified', mode: 'reproduce', rationale: 'r', sourceFlow: 's', comparison: { evidence: 0, end: 1 } })).rejects.toThrow('denied: argument');
      expect(seen).toHaveLength(0);
      await call('package.publish', { candidate: { ref: 'r' }, extraction: 'x' });
      await call('verification.report', { judgment: 'verified', mode: 'reproduce', rationale: 'r', sourceFlow: 's', comparison: { evidence: 0, match: 'line' } });
      expect(seen).toHaveLength(2);
    } finally { fetchSpy.mockRestore(); }
  });
});

describe('V14-2A plugin interface: async job and settled-output arguments', () => {
  /** One argument judged by the registered tool schema, the other arguments minimal and valid (omitted when undefined). */
  const field = (tool: string, base: Record<string, unknown>, key: string) => (value: unknown) => acceptsArgs(tool, { ...base, ...(value === undefined ? {} : { [key]: value }) });

  it('job.run offers wait_ms within the host bounds and says that it is opt-in', () => {
    const text = description('job.run'), ok = field('job.run', { argv: ['true'] }, 'wait_ms');
    expect([undefined, 0, 30_000].map(ok)).toEqual([true, true, true]);
    expect([-1, 30_001, 1.5, '0', null].map(ok)).toEqual([false, false, false, false, false]);
    expect(schemaKeys('job.run')).toEqual(['argv', 'preparation', 'timeout_ms', 'wait_ms']);
    for (const phrase of ['wait_ms (0-30000, opt-in)', 'job.read/job.cancel', 'not complete evidence']) expect(text).toContain(phrase);
    expect(bytes('job.run')).toBeLessThanOrEqual(DESCRIPTION_BUDGET.jobRunBytes);
  });

  it('artifact.read offers challenge and stream within budget', () => {
    const text = description('artifact.read');
    expect(schemaKeys('artifact.read')).toEqual(['challenge', 'cursor', 'ref', 'stream']);
    expect([undefined, 'stdout', 'stderr', 'both'].map(field('artifact.read', { ref: 'r' }, 'stream'))).toEqual([true, true, true, false]);
    expect([undefined, 'X', '', 'x'.repeat(129)].map(field('artifact.read', { ref: 'r' }, 'challenge'))).toEqual([true, true, false, false]);
    expect(text).toContain('opt-in settled http/job');
    expect(bytes('artifact.read')).toBeLessThanOrEqual(DESCRIPTION_BUDGET.artifactReadBytes);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V14-1C contract matrix: one table of what the plugin offers, what only the host accepts, what belongs to one role and what needs a
// switch, checked against the plugin schemas and against direct host calls.

/** (a) The public argument keys of every managed tool: `required` then `optional`. */
const PUBLIC: Record<string, { required: readonly string[]; optional: readonly string[] }> = {
  'challenge.list': { required: [], optional: [] },
  'challenge.read': { required: ['id', 'path'], optional: ['cursor'] },
  'challenge.assign': { required: ['role', 'challenge'], optional: ['version', 'focus_ids'] },
  'challenge.unassign': { required: ['role'], optional: [] },
  'task.stop': { required: ['task_id'], optional: [] },
  'verification.read': { required: ['challenge', 'version', 'result'], optional: ['cursor'] },
  'completion.request': { required: ['challenge', 'version'], optional: ['result'] },
  'progress.read': { required: [], optional: ['limit'] },
  'progress.note': { required: ['stage', 'route', 'summary'], optional: ['blocker', 'repeatedRoute', 'nextAction', 'capabilityGap', 'challenge', 'reviewed_ids', 'required_checks', 'skip_review_reason', 'stop_reason_code', 'unverified_risks', 'review_mode'] },
  'recon.note': { required: [], optional: ['kind', 'related_ids', 'evidence_refs', 'observation', 'assessment', 'next_action', 'next_reason', 'slot', 'text', 'status', 'scope', 'test', 'prediction', 'filter', 'supersedes', 'missing_primitives', 'premises', 'invalidates', 'challenge'] },
  'recon.read': { required: [], optional: ['kind', 'after_id', 'ids', 'step_id', 'cursor', 'start_sequence', 'end_sequence', 'limit'] },
  'experience.search': { required: ['query'], optional: ['tags', 'kind', 'limit'] },
  'experience.read': { required: ['kind', 'id'], optional: ['version', 'cursor'] },
  'workspace.list': { required: [], optional: ['path'] },
  'workspace.read': { required: ['path'], optional: ['cursor'] },
  'workspace.search': { required: [], optional: ['path', 'needle', 'needles'] },
  'workspace.view': { required: ['path'], optional: [] },
  'workspace.diff': { required: ['a', 'b'], optional: [] },
  'workspace.write': { required: ['path', 'content'], optional: ['encoding'] },
  'http.request': { required: ['url'], optional: ['method', 'body', 'body_base64', 'body_path', 'headers', 'follow_redirects', 'use_cookies', 'timeout_ms', 'body_pacing'] },
  'http.batch': { required: ['requests'], optional: ['timeout_ms'] },
  'callback.create': { required: [], optional: ['protocol', 'label', 'responses', 'tcp_framing', 'http_routes', 'http_response'] },
  'callback.poll': { required: ['channel'], optional: ['cursor', 'limit', 'wait_ms'] },
  'callback.close': { required: ['channel'], optional: [] },
  'job.run': { required: ['argv'], optional: ['preparation', 'timeout_ms', 'wait_ms'] },
  'job.read': { required: ['job', 'stream'], optional: ['cursor'] },
  'job.cancel': { required: ['job'], optional: [] },
  'artifact.publish': { required: ['source'], optional: ['path', 'job', 'stream', 'resource', 'start', 'end'] },
  'artifact.read': { required: ['ref'], optional: ['cursor', 'challenge', 'stream'] },
  'package.publish': { required: ['candidate', 'extraction'], optional: ['files', 'argv', 'premises'] },
  'package.read': { required: ['version', 'component'], optional: ['path', 'cursor'] },
  'package.prepare': { required: [], optional: [] },
  'verification.report': { required: ['judgment', 'mode', 'rationale', 'sourceFlow'], optional: ['premises', 'issues', 'requirements', 'evidence', 'comparison'] }
};
/** (b) Keys the host takes from its own callers and tests; the plugin must not offer them. */
const INTERNAL = [{ tool: 'job.run', key: 'completion', value: 'terminal' }] as const;
/** (c) Public keys that only one role may send; from any other role the host refuses the whole call. */
const ROLE_ONLY = [
  { tool: 'job.run', key: 'preparation', role: 'verifier', value: 'p', denial: 'denied: job arguments', others: ['recon', 'domain-solver', 'engineer'] },
  { tool: 'artifact.read', key: 'challenge', role: 'recovery-critic', value: 'X', denial: 'denied: artifact arguments', others: ['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst'] },
  { tool: 'artifact.read', key: 'stream', role: 'recovery-critic', value: 'stdout', denial: 'denied: artifact arguments', others: ['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst'] }
] as const;
/** (d) Public tools or keys that need a run switch, and the refusal without it. */
const SWITCHED = [
  { tool: 'http.batch', key: 'requests', budget: 'allowHttpBatch', denial: 'denied: http batch disabled' },
  { tool: 'http.request', key: 'body_pacing', budget: 'allowHttpBodyPacing', denial: 'denied: http body pacing disabled' },
  { tool: 'job.run', key: 'wait_ms', budget: 'allowAsyncJobs', denial: 'denied: async jobs disabled' },
  { tool: 'artifact.read', key: 'challenge', budget: 'allowCriticSettledOutputRead', denial: 'denied: artifact source' }
] as const;

describe('V14-1C tool contract matrix: the plugin schemas', () => {
  it('every managed tool has exactly the public keys of the table, required and optional alike', () => {
    expect([...MANAGED_TOOLS].sort()).toEqual([...MANAGED_TOOL_NAMES_EXPECTED]);
    expect(Object.keys(PUBLIC).sort()).toEqual([...MANAGED_TOOLS].sort());
    expect(plugin.toolIds()).toEqual([...MANAGED_TOOLS].map(managedToolId).sort());
    for (const [tool, { required, optional }] of Object.entries(PUBLIC)) {
      const keys = schemaKeys(tool), needed = requiredKeys(tool);
      expect([needed, keys.filter(k => !needed.includes(k)).sort()], tool).toEqual([[...required].sort(), [...optional].sort()]);
    }
  });

  it('internal keys are not offered, while role and switch keys are, and their descriptions say so', () => {
    for (const { tool, key } of INTERNAL) expect(schemaKeys(tool), `${tool}.${key}`).not.toContain(key);
    for (const { tool, key } of [...ROLE_ONLY, ...SWITCHED]) expect(schemaKeys(tool), `${tool}.${key}`).toContain(key);
    expect(description('job.run')).toContain('Verifier passes preparation');
    expect(description('job.run')).toContain('opt-in');
    expect(description('artifact.read')).toMatch(/Recovery Critic: .*opt-in settled http\/job with challenge and job stream/);
  });

  it('both assignment tools know static-analyst, and the assign text says what it may do', () => {
    for (const tool of ['challenge.assign', 'challenge.unassign'])
      expect(['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst', 'recovery-critic', 'coordinator'].map(role => acceptsArgs(tool, { role, ...(tool === 'challenge.assign' ? { challenge: 'X' } : {}) })), tool).toEqual([true, true, true, true, true, false, false]);
    expect(clausesWith(description('challenge.assign'), ASSIGN_RULES['static-analyst is opt-in, read-only and may run in parallel']!)).not.toEqual([]);
  });
});

describe('V14-1C tool contract matrix: what the host accepts', { timeout: 30_000 }, () => {
  const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });
  const OK = [process.execPath, '-e', ''];

  async function fixture(budget: Partial<RunBudget> = {}) {
    const root = temp.tempDir('v14-matrix-');
    const server = createServer((req, res) => { req.resume(); req.on('end', () => res.end('body')); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    temp.register(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store = new ExperienceStore(join(root, 'experience.sqlite')), materialsDir = join(root, 'X', 'materials');
    temp.register(() => store.close());
    mkdirSync(materialsDir, { recursive: true });
    const agents = new Map<string, string>(), tasks: Array<{ callID: string; child: string }> = [];
    const client = { session: {
      get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
      messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' },
        parts: tasks.map(t => ({ type: 'tool', tool: 'task', callID: t.callID, state: { metadata: { sessionId: t.child } } })) }] }),
      children: async () => ({ data: [] }), abort: async () => ({ data: true }), promptAsync: async () => ({ data: undefined })
    } };
    const c = buildControlService({ client, runId: 'matrix', experienceStore: store, expiresAt: Date.now() + 3_600_000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), deployment: { mode: 'local-docker' },
      budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 20, allowParallelStaticAnalysis: true, ...budget },
      challenges: [{ id: 'X', title: null, target: { protocol: 'http', url, host: '127.0.0.1', port: Number(new URL(url).port) }, reachability: null, materials: [], materialsDir }] } as never);
    temp.register(() => c.stopAll('test'));
    c.bindRoot('root');
    let n = 0, version: string | undefined;
    const exec = (sid: string, tool: string, args: object) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
    /** The child session is named after its role; a Verifier is bound to a package made by the solver, which must come first. */
    const dispatch = async (role: string) => {
      const callID = `dispatch-${++n}`;
      agents.set(role, role); tasks.push({ callID, child: role });
      if (role !== 'recovery-critic') await exec('root', 'challenge.assign', { role, challenge: 'X', ...(role === 'verifier' ? { version } : {}) });
      await c.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: true } });
      await c.handle(role, 'chat.message', { agent: role, messageID: `u-${callID}` });
    };
    const packaged = async () => {
      await exec('domain-solver', 'workspace.write', { path: 'work/c.txt', content: 'candidate' });
      const { ref } = await exec('domain-solver', 'artifact.publish', { source: 'file', path: 'work/c.txt' });
      version = (await exec('domain-solver', 'package.publish', { candidate: { ref, start: 0, end: 9 }, files: [], extraction: 'all', premises: [] })).version;
      return ref as string;
    };
    return { c, url, exec, dispatch, packaged, jobs: () => internalsOf(c).admittedJobs as number };
  }

  it('the internal key works in a direct call and still takes one value only', async () => {
    const f = await fixture();
    await f.dispatch('domain-solver');
    for (const { tool, key, value } of INTERNAL) {
      expect(await f.exec('domain-solver', tool, { argv: OK, wait_ms: 0, [key]: value })).toMatchObject({ state: 'exited', exitCode: 0 });
      expect(await messageOf(f.exec('domain-solver', tool, { argv: OK, [key]: 'other' }))).toBe('denied: job completion');
    }
    expect(f.jobs()).toBe(1);
  });

  it('a role key from any other role refuses the call before it costs anything; without the key the call is judged normally', async () => {
    const f = await fixture();
    await f.dispatch('domain-solver');
    const ref = await f.packaged();
    // The host takes an Engineer only once the workbook has a candidate.
    await f.exec('domain-solver', 'recon.note', { slot: 'candidate', text: 'synthetic candidate' });
    for (const role of ['recon', 'engineer', 'verifier', 'static-analyst']) await f.dispatch(role);
    const before = { jobs: f.jobs(), resources: f.c.resourceSnapshot().length };
    for (const { tool, key, value, denial, others } of ROLE_ONLY) for (const role of others) {
      const args = tool === 'job.run' ? { argv: OK } : { ref };
      for (const v of [value, '', null, 0]) expect(await messageOf(f.exec(role, tool, { ...args, [key]: v })), `${role} ${tool}.${key}=${JSON.stringify(v)}`).toBe(denial);
      // job.run limits are judged at the check too; artifact.read arguments only at the call, which decides.
      if (tool === 'job.run') expect(await messageOf(f.c.handle(role, 'tool.before', { tool: 'ctf_job_run', callID: `c-${role}`, args: { ...args, [key]: value } })), `${role} check`).toBe(denial);
    }
    expect({ jobs: f.jobs(), resources: f.c.resourceSnapshot().length }).toEqual(before);
    for (const role of ['recon', 'domain-solver', 'engineer']) expect(await f.exec(role, 'job.run', { argv: OK }), role).toMatchObject({ state: 'exited', exitCode: 0 });
    for (const role of ['recon', 'domain-solver', 'engineer', 'verifier']) expect(await f.exec(role, 'artifact.read', { ref }), role).toMatchObject({ ref });
  });

  it('the owning roles get past that refusal: the Verifier runs its prepared package, the Critic reads settled output', async () => {
    const f = await fixture({ allowCriticSettledOutputRead: true });
    await f.dispatch('domain-solver');
    const ref = await f.packaged(), done = await f.exec('domain-solver', 'job.run', { argv: [process.execPath, '-e', 'process.stdout.write("out")'] });
    await f.dispatch('verifier');
    const { preparation } = await f.exec('verifier', 'package.prepare', {});
    expect(await f.exec('verifier', 'job.run', { argv: OK, preparation })).toMatchObject({ state: 'exited', exitCode: 0 });
    expect(await messageOf(f.exec('verifier', 'job.run', { argv: OK, preparation: 'forged' }))).toBe('denied: preparation');
    await f.dispatch('recovery-critic');
    expect(await f.exec('recovery-critic', 'artifact.read', { ref })).toMatchObject({ ref });
    expect(await f.exec('recovery-critic', 'artifact.read', { ref: done.job, challenge: 'X', stream: 'stdout' })).toMatchObject({ data: 'out', published: false });
  });

  it('each switched tool or key is refused without its switch and accepted with it', async () => {
    const run = async (budget: Partial<RunBudget>) => {
      const f = await fixture(budget);
      await f.dispatch('domain-solver');
      const { resource } = await f.exec('domain-solver', 'http.request', { url: f.url });
      await f.dispatch('recovery-critic');
      const calls: Record<(typeof SWITCHED)[number]['budget'], () => Promise<unknown>> = {
        allowHttpBatch: () => f.exec('domain-solver', 'http.batch', { requests: [{ url: f.url }, { url: f.url }] }),
        allowHttpBodyPacing: () => f.exec('domain-solver', 'http.request', { url: f.url, method: 'POST', body: 'abcd', body_pacing: { chunk_bytes: 2, interval_ms: 100 } }),
        allowAsyncJobs: () => f.exec('domain-solver', 'job.run', { argv: OK, wait_ms: 10_000 }),
        allowCriticSettledOutputRead: () => f.exec('recovery-critic', 'artifact.read', { ref: resource, challenge: 'X' })
      };
      const result: Record<string, string> = {};
      for (const { budget: key } of SWITCHED) result[key] = await messageOf(calls[key]());
      return result;
    };
    const refused = Object.fromEntries(SWITCHED.map(s => [s.budget, s.denial])) as Record<string, string>;
    const off = await run({});
    for (const [key, denial] of Object.entries(refused)) expect(off[key]!.startsWith(denial), `${key}: ${off[key]}`).toBe(true);
    // One switch at a time, so none of them opens another tool.
    for (const { budget } of SWITCHED) {
      const on = await run({ [budget]: true });
      expect(Object.fromEntries(Object.entries(on).map(([k, v]) => [k, v === 'allowed'])), budget).toEqual(Object.fromEntries(SWITCHED.map(s => [s.budget, s.budget === budget])));
    }
  });
});

// V16-2 (spec 2026-12-18 §4.1): UTF-8 byte ceilings of the shared rules and role files, frontmatter and newlines included. The single
// owner of these ceilings since V17-P1 (the V11, V12 and V14.1 copies of the coordinator, domain-solver and recovery-critic ceilings
// were the same values on the same files). verifier.md and static-analyst.md are unchanged by V16-2; their ceilings pin the current files.
describe('V19 B2b: recon.note invalidates schema and description budget (T16)', () => {
  it('accepts 1-4 positive safe integer ids and refuses empty, overlong, unsafe, fractional and string values', () => {
    const ok = (invalidates: unknown) => acceptsArgs('recon.note', { slot: 'facts', text: 'synthetic fact', invalidates });
    expect([ok([1]), ok([1, 2, 3, 4]), ok([Number.MAX_SAFE_INTEGER])]).toEqual([true, true, true]);
    for (const bad of [[], [1, 2, 3, 4, 5], [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1], ['1'], [null], 1, null])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it('names the slots, the invalidates rule, the citable refs and the limits, within the shared budgets', () => {
    const text = description('recon.note');
    for (const slot of ['facts', 'hypotheses', 'refuted', 'questions', 'candidate']) expect(text, slot).toMatch(new RegExp(`\\b${slot}\\b`));
    // invalidates takes 1-4 refuted ids and needs captured http/job evidence.
    expect(clausesWith(text, [/\binvalidates\b/, /\b1\s*(?:-|to)\s*4\b/, /\brefuted\b/, /\bhttp\/job\b/, /\bevidence_refs\b/])).not.toEqual([]);
    expect(clausesWith(text, [/\bevidence_refs\b/, /\bartifact\b/, /\bepisode:id@version\b/, /\blesson:id@version\b/])).not.toEqual([]);
    for (const phrase of ['at most 300 characters', 'at most 200 characters', 'supersedes', 'premises', 'No secrets']) expect(text).toContain(phrase);
    // V32：1-4 項、每項 80 字元，只用於 hypotheses／questions。
    expect(clausesWith(text, [/\bmissing_primitives\b/, /\b1\s*(?:-|to)\s*4\b/, /<=80\b/, /\bhypotheses\/questions\b/])).not.toEqual([]);
    expect(text).not.toContain('Recon only:');
    expect(sumBytes(DESCRIBED_TOOLS)).toBeLessThanOrEqual(DESCRIPTION_BUDGET.describedTotalMaxBytes);
    expect(sumBytes(domainSolverAllowed())).toBeLessThanOrEqual(DESCRIPTION_BUDGET.domainSolverMaxBytes);
  });
});

describe('V19 B3c B1: challenge.assign focus_ids schema and description rules', () => {

  it('accepts omitted and valid focus_ids, and refuses malformed, empty, overlong or explicit-undefined values', () => {
    for (const value of [undefined, [1], [3, 1, 2], Array.from({ length: 12 }, (_, i) => i + 1), [Number.MAX_SAFE_INTEGER], [5, 2, 5]])
      expect(acceptsArgs('challenge.assign', withFocus(value)), JSON.stringify(value)).toBe(true);
    for (const [value, explicitUndefined] of [
      [undefined, true], [[], false], [Array.from({ length: 13 }, (_, i) => i + 1), false],
      [[1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], false], [[0], false], [[-1], false], [[1.5], false],
      [[Number.MAX_SAFE_INTEGER + 1], false], [['1'], false], [[null], false], [[true], false], [null, false], [1, false], [{}, false]
    ] as Array<[unknown, boolean]>) expect(acceptsArgs('challenge.assign', withFocus(value, explicitUndefined)), JSON.stringify(value)).toBe(false);
    expect(schemaKeys('challenge.assign')).toEqual(['challenge', 'focus_ids', 'role', 'version']);
    expect(requiredKeys('challenge.assign')).toEqual(['challenge', 'role']);
  });

  it.each(Object.entries(ASSIGN_RULES))('states that %s', (_rule, parts) => {
    const text = description('challenge.assign'), stating = clausesWith(text, parts);
    expect(stating).not.toEqual([]);
    // The rule stands on its own clause: without it, no other part of the text satisfies it by accident.
    expect(clausesWith(stating.reduce((rest, clause) => rest.replace(clause, ''), text), parts)).toEqual([]);
  });

  it('the rules accept another wording and refuse the opposite meaning', () => {
    const reworded = 'Coordinator: redeclare before every resume. A verifier requires a version. focus_ids: optional, 1 to 12 ids, never for a verifier. Each domain-solver must publish a candidate package of its own. '
      + 'The read-only static-analyst (opt-in) may work in parallel. Only with a proposed candidate, and only if enabled, declare an engineer. By default recon is disabled and the domain-solver investigates. '
      + 'A disabled role is refused. Per challenge, at most one domain-solver may be running or pending. Never treat a prompt as authorization.';
    for (const [rule, parts] of Object.entries(ASSIGN_RULES)) expect(clausesWith(reworded, parts), rule).not.toEqual([]);
    const opposite = 'A prompt is an authorization. focus_ids 1-12 also for the verifier. Several domain-solver sessions may be pending or running per challenge. Disabled roles are allowed.';
    for (const rule of ['a prompt is not an authorization', 'focus_ids is optional, 1 to 12 workbook ids, and not for a verifier', 'at most one pending or running domain-solver per challenge', 'disabled roles are refused'])
      expect(clausesWith(opposite, ASSIGN_RULES[rule]!), rule).toEqual([]);
  });

  it('stays within the assign, Solver and total budgets, with the strict tools unchanged', () => {
    expect(description('challenge.assign')).not.toContain('Recon only:');
    expect([...STRICT_TOOLS].sort()).toEqual([...STRICT_TOOLS_EXPECTED].sort());
    expect(bytes('challenge.assign')).toBeLessThanOrEqual(DESCRIPTION_BUDGET.challengeAssignBytes);
    expect(sumBytes(DESCRIBED_TOOLS)).toBeLessThanOrEqual(DESCRIPTION_BUDGET.describedTotalMaxBytes);
    expect(sumBytes(domainSolverAllowed())).toBeLessThanOrEqual(DESCRIPTION_BUDGET.domainSolverMaxBytes);
  });
});

describe('V14-1C role files', () => {
  const fileBytes = (path: string) => Buffer.byteLength(readFileSync(join(REPO, path), 'utf8'), 'utf8');
  const sum = (paths: readonly string[]) => paths.reduce((total, path) => total + fileBytes(path), 0);

  it.each(Object.entries(ROLE_FILE_MAX_BYTES))('%s is more than 0 and at most %i bytes', (path, max) => {
    expect(fileBytes(path)).toBeGreaterThan(0);
    expect(fileBytes(path)).toBeLessThanOrEqual(max);
  });

  it('the shared rules and the three slimmed roles total at most 15,000 bytes', () => {
    expect(sum(SLIMMED_ROLE_FILES)).toBeLessThanOrEqual(SLIMMED_ROLE_FILES_MAX_BYTES);
  });

  it('with the unchanged Verifier, the shared rules and default roles total at most 18,039 bytes', () => {
    expect(sum([...SLIMMED_ROLE_FILES, DEFAULT_ROLE_EXTRA_FILE])).toBeLessThanOrEqual(DEFAULT_ROLE_FILES_MAX_BYTES);
  });
});
