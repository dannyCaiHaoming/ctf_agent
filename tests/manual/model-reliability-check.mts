// V3/V6.1/V15 L2 acceptance: the real local OpenCode v2.5.1 runtime (startManagedOpenCode via launch()) against a
// loopback OpenAI-compatible mock HTTP provider. Eight controlled scenarios (normal, slow_normal, request_timeout,
// stream_stalled, provider_error, user_cancel, overall_deadline, background_child_isolation) plus four SF-06 engine
// probes (v2_policies_isolation, v2_context_hook_fail_closed, v2_strict_schema_unknown_key,
// v2_workspace_view_file_content). Zero real model calls, zero external network: every provider is
// http://127.0.0.1:<port>. Every case asserts status / stopReason / finalFailureCategory, providerRequests === 1,
// per-call evidence (evidence/model-calls.json), elapsed bounds and cleanup (no residual mock connection, no OpenCode
// process left with the run directory as its cwd). Any mismatch exits non-zero.
//
// Elapsed bounds are checked on the run clock (`runElapsedMs`: engine ready -> launch() returned), the same basis as the
// run deadline; the total including the OpenCode boot (`elapsedMs`) is reported next to it.
// v2.5.1 delivers structured retry errors to plugins: provider_error must carry httpStatusCode === 503 (strict).
//
// V6.1 design §3 adds the eighth case, `background_child_isolation`: a scripted mock (still loopback, zero real model
// calls) lets the root dispatch a background domain-solver with the native v2 `subagent` tool whose stream stalls; the
// host isolates the child and wakes the idle root through the public client `promptAsync` (v2 synthetic inbox notice).
// The case collects every provider request body and checks the audit and the woken root request.
//
// Usage: npx tsx tests/manual/model-reliability-check.mts [--json] [--case <name>[,<name>...]] [--keep]
// OpenCode binary: OPENCODE_BIN, else ~/.local/bin/opencode, else `opencode` on PATH (version must be 2.5.1).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { accessSync, constants, readdirSync, readlinkSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { launch } from '../../apps/launcher/src/launch.js';
import { OPENCODE_RUNTIME_VERSION, parseOpenCodeVersion } from '../../packages/opencode-bridge/src/server.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function resolveOpenCodeBin(): string {
  const fromEnv = process.env.OPENCODE_BIN?.trim();
  if (fromEnv) return fromEnv;
  const candidate = join(homedir(), '.local', 'bin', 'opencode');
  try { accessSync(candidate, constants.X_OK); return candidate; } catch { return 'opencode'; }
}

type Behavior = 'normal' | 'slow_normal' | 'request_timeout' | 'stream_stalled' | 'provider_error' | 'user_cancel' | 'overall_deadline';
interface Case {
  name: Behavior;
  limits: { request: number; streamIdle: number; deadline: number; maxRetries: number };
  expect: { status: string; stopReason: string; finalFailureCategory: string; outcome: string; timeoutSource?: string; firstActivity?: boolean;
    usage: 'reported' | 'unavailable'; maxElapsedMs: number; minDurationMs?: number; providerErrorClass?: string; httpStatusCode?: number; cancelled?: boolean;
    maxAbortToReturnMs?: number };
}

const CASES: Case[] = [
  { name: 'normal', limits: { request: 6000, streamIdle: 3000, deadline: 15000, maxRetries: 0 },
    expect: { status: 'completed', stopReason: 'completed', finalFailureCategory: 'none', outcome: 'completed', timeoutSource: 'none', usage: 'reported', maxElapsedMs: 10000 } },
  { name: 'slow_normal', limits: { request: 6000, streamIdle: 2000, deadline: 15000, maxRetries: 0 },
    expect: { status: 'completed', stopReason: 'completed', finalFailureCategory: 'none', outcome: 'completed', usage: 'reported', maxElapsedMs: 12000, minDurationMs: 1600 } },
  { name: 'request_timeout', limits: { request: 2000, streamIdle: 1500, deadline: 15000, maxRetries: 0 },
    expect: { status: 'failed', stopReason: 'model_request_timeout', finalFailureCategory: 'request_timeout', outcome: 'request_timeout', timeoutSource: 'request_timeout',
      firstActivity: true, usage: 'unavailable', maxElapsedMs: 8000 } },
  { name: 'stream_stalled', limits: { request: 10000, streamIdle: 1500, deadline: 15000, maxRetries: 0 },
    expect: { status: 'failed', stopReason: 'model_stream_stalled', finalFailureCategory: 'stream_stalled', outcome: 'stream_stalled', timeoutSource: 'stream_idle_timeout',
      firstActivity: true, usage: 'unavailable', maxElapsedMs: 8000 } },
  { name: 'provider_error', limits: { request: 8000, streamIdle: 4000, deadline: 15000, maxRetries: 0 },
    expect: { status: 'failed', stopReason: 'provider_error', finalFailureCategory: 'provider_error', outcome: 'provider_error', providerErrorClass: 'server_error',
      httpStatusCode: 503, usage: 'unavailable', maxElapsedMs: 8000 } },
  { name: 'user_cancel', limits: { request: 10000, streamIdle: 8000, deadline: 15000, maxRetries: 0 },
    expect: { status: 'cancelled', stopReason: 'user_cancelled', finalFailureCategory: 'user_cancelled', outcome: 'cancelled', cancelled: true, usage: 'unavailable',
      maxElapsedMs: 15000, maxAbortToReturnMs: 5000 } },
  // Design table: deadline=2500. On the reference machine OpenCode needs time from engine-ready to the first provider
  // request; 4000 keeps the request in flight when the deadline fires, still far below request=12000, and keeps the same
  // 8 s bound.
  { name: 'overall_deadline', limits: { request: 12000, streamIdle: 3000, deadline: 4000, maxRetries: 0 },
    expect: { status: 'deadline_exceeded', stopReason: 'deadline', finalFailureCategory: 'overall_deadline', outcome: 'deadline_exceeded', timeoutSource: 'overall_deadline',
      firstActivity: true, usage: 'unavailable', maxElapsedMs: 8000 } }
];

const MODEL = 'mock-model';
const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, number>) => `data: ${JSON.stringify({
  id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL,
  choices: usage && !finish ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
const USAGE = { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 };

/** Native OpenCode v2.5.1 config: `providers` + `package` + `settings`. */
const v2OpenCodeConfig = (port: number, extra: Record<string, unknown> = {}) => ({
  model: `mock/${MODEL}`,
  providers: {
    mock: {
      package: '@ai-sdk/openai-compatible', name: 'Mock',
      settings: { apiKey: '{env:MODEL_RELIABILITY_MOCK_KEY}', baseURL: `http://127.0.0.1:${port}/v1` },
      models: { [MODEL]: { name: 'Mock model' } }
    }
  },
  ...extra
});

/** Loopback OpenAI-compatible provider with one fixed behavior; counts chat completion requests and tracks sockets. */
async function startMock(behavior: Behavior, onRequest: () => void) {
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setInterval>>();
  let requests = 0, otherRequests = 0;
  const sse = (res: ServerResponse) => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const finish = (res: ServerResponse) => {
    res.write(chunk({}, 'stop')); res.write(chunk({}, null, USAGE)); res.end('data: [DONE]\n\n');
  };
  const every = (res: ServerResponse, ms: number) => {
    const t = setInterval(() => { if (!res.destroyed) res.write(chunk({ content: 'working ' })); }, ms);
    timers.add(t); res.on('close', () => { clearInterval(t); timers.delete(t); });
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { otherRequests++; res.writeHead(404).end(); return; }
      requests++; onRequest();
      switch (behavior) {
        case 'normal': sse(res); res.write(chunk({ role: 'assistant', content: 'Run finished: ' })); res.write(chunk({ content: 'nothing further to do.' })); finish(res); return;
        case 'slow_normal': {
          const parts = ['Run finished: ', 'nothing further ', 'to do.'];
          setTimeout(() => {
            if (res.destroyed) return;
            sse(res);
            parts.forEach((text, i) => setTimeout(() => {
              if (res.destroyed) return;
              res.write(chunk({ ...(i === 0 ? { role: 'assistant' } : {}), content: text }));
              if (i === parts.length - 1) setTimeout(() => { if (!res.destroyed) finish(res); }, 50);
            }, i * 400));
          }, 1200);
          return;
        }
        case 'request_timeout': case 'overall_deadline': sse(res); res.write(chunk({ role: 'assistant', content: 'working ' })); every(res, 400); return;
        case 'stream_stalled': sse(res); res.write(chunk({ role: 'assistant', content: 'working ' })); return; // then silence, socket kept open
        case 'provider_error': res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'mock upstream unavailable', type: 'server_error', code: 'unavailable' } })); return;
        case 'user_cancel': return; // accepted and kept pending: no headers, no body
      }
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mock provider did not bind');
  return {
    port: address.port,
    get requests() { return requests; },
    get otherRequests() { return otherRequests; },
    get openSockets() { return sockets.size; },
    async close() { for (const t of timers) clearInterval(t); for (const s of sockets) s.destroy(); await new Promise<void>(done => server.close(() => done())); }
  };
}

/** Linux: processes whose cwd is inside the run's OpenCode directory (the engine is spawned there). */
function residualProcesses(directory: string): number[] {
  const found: number[] = [];
  let entries: string[] = [];
  try { entries = readdirSync('/proc'); } catch { return found; }
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    try { const cwd = readlinkSync(`/proc/${pid}/cwd`); if (cwd === directory || cwd.startsWith(directory + '/')) found.push(Number(pid)); } catch { /* gone or not ours */ }
  }
  return found;
}

interface CaseResult { name: string; pass: boolean; failures: string[]; facts: Record<string, unknown> }

async function runCase(c: Case, binary: string, keep: boolean): Promise<CaseResult> {
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
  const dir = await mkdtemp(join(tmpdir(), `model-reliability-${c.name}-`));
  const cancel = new AbortController();
  let abortAt: number | undefined;
  const mock = await startMock(c.name, () => {
    if (c.name === 'user_cancel' && abortAt === undefined) setTimeout(() => { abortAt = Date.now(); cancel.abort(); }, 500);
  });
  const facts: Record<string, unknown> = {};
  try {
    process.env.MODEL_RELIABILITY_MOCK_KEY = 'mock-provider-key-not-a-secret-0001';
    await writeFile(join(dir, 'opencode.json'), JSON.stringify(v2OpenCodeConfig(mock.port)));
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'offline', statement: 'Offline fixture used only for the reliability check.' }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: `model-reliability-${c.name}`, opencode: { configPath: 'opencode.json', binaryPath: binary },
      challenges: 'challenges.json', reference: { enabled: false }, learning: { enabled: false, maxObservableTokens: 1, wallClockMs: 1 },
      budget: { wallClockMs: c.limits.deadline, maxSteps: 10, maxToolJobs: 1, maxObservableTokens: 200000,
        modelRequestTimeoutMs: c.limits.request, modelStreamIdleTimeoutMs: c.limits.streamIdle, maxProviderRetries: c.limits.maxRetries }, os: { platform: 'linux' } }));
    const started = Date.now();
    const result = await launch({ profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', allowHostJobs: true, experienceDb: 'isolated',
      deadlineMs: c.limits.deadline, signal: cancel.signal });
    const returnedAt = Date.now();
    const elapsedMs = returnedAt - started;
    const runDir = join(dir, 'runs', 'run');
    const run = JSON.parse(await readFile(join(runDir, 'state', 'run.json'), 'utf8')) as Record<string, any>;
    const engineReadyT = (run.timeline as Array<{ t: number; event: string }> | undefined)?.find(item => item.event === 'opencode_started')?.t;
    const runElapsedMs = engineReadyT === undefined ? elapsedMs : elapsedMs - engineReadyT;
    const calls = JSON.parse(await readFile(join(runDir, 'evidence', 'model-calls.json'), 'utf8')) as Array<Record<string, any>>;
    // Cleanup: give in-flight socket closes a moment, then require none left.
    for (let i = 0; i < 20 && mock.openSockets > 0; i++) await delay(100);
    const residual = residualProcesses(join(runDir, 'opencode'));
    const root = calls.find(call => call.sessionID === run.rootSessionId) ?? calls[0];
    Object.assign(facts, { status: result.status, stopReason: run.stopReason, finalFailureCategory: run.modelReliability?.finalFailureCategory,
      providerRequests: mock.requests, otherProviderRequests: mock.otherRequests, elapsedMs, runElapsedMs, admittedCalls: calls.length,
      outcome: root?.outcome, timeoutSource: root?.timeoutSource, firstActivityAt: root?.firstActivityAt ?? null, durationMs: root?.durationMs,
      providerErrorClass: root?.providerErrorClass, httpStatusCode: root?.httpStatusCode, retryAttempts: root?.retryAttempts, cancelled: root?.cancelled,
      usage: root?.observedUsage?.availability, openSockets: mock.openSockets, residualProcesses: residual.length,
      ...(abortAt !== undefined ? { abortToReturnMs: returnedAt - abortAt } : {}) });
    check(result.status === c.expect.status, `status ${result.status} != ${c.expect.status}`);
    check(run.status === c.expect.status, `run.json status ${run.status} != ${c.expect.status}`);
    check(run.stopReason === c.expect.stopReason, `stopReason ${run.stopReason} != ${c.expect.stopReason}`);
    check(run.modelReliability?.finalFailureCategory === c.expect.finalFailureCategory, `finalFailureCategory ${run.modelReliability?.finalFailureCategory} != ${c.expect.finalFailureCategory}`);
    check(mock.requests === 1, `providerRequests ${mock.requests} != 1`);
    check(!!root, 'no model call record');
    check(root?.outcome === c.expect.outcome, `outcome ${root?.outcome} != ${c.expect.outcome}`);
    if (c.expect.timeoutSource) check(root?.timeoutSource === c.expect.timeoutSource, `timeoutSource ${root?.timeoutSource} != ${c.expect.timeoutSource}`);
    if (c.expect.firstActivity) check(root?.firstActivityAt !== null && root?.firstActivityAt !== undefined, 'firstActivityAt is null');
    check(root?.observedUsage?.availability === c.expect.usage, `observedUsage ${root?.observedUsage?.availability} != ${c.expect.usage}`);
    if (c.expect.usage === 'unavailable') check(root?.observedUsage?.input === null && root?.observedUsage?.output === null, 'unavailable usage carries numbers');
    check(engineReadyT !== undefined, 'opencode_started missing from the timeline');
    check(runElapsedMs < c.expect.maxElapsedMs, `run elapsed ${runElapsedMs}ms >= ${c.expect.maxElapsedMs}ms`);
    if (c.expect.minDurationMs !== undefined) check((root?.durationMs ?? 0) >= c.expect.minDurationMs, `durationMs ${root?.durationMs} < ${c.expect.minDurationMs}`);
    if (c.expect.providerErrorClass) check(root?.providerErrorClass === c.expect.providerErrorClass, `providerErrorClass ${root?.providerErrorClass} != ${c.expect.providerErrorClass}`);
    if (c.expect.httpStatusCode !== undefined) check(root?.httpStatusCode === c.expect.httpStatusCode, `httpStatusCode ${root?.httpStatusCode} != ${c.expect.httpStatusCode}`);
    if (c.expect.cancelled !== undefined) check(root?.cancelled === c.expect.cancelled && run.modelReliability?.cancelled === c.expect.cancelled, 'cancelled flag mismatch');
    if (c.expect.maxAbortToReturnMs !== undefined) check(abortAt !== undefined && returnedAt - abortAt < c.expect.maxAbortToReturnMs, `abort->return ${abortAt === undefined ? 'n/a' : returnedAt - abortAt}ms`);
    check(mock.openSockets === 0, `${mock.openSockets} mock provider connection(s) still open`);
    check(residual.length === 0, `${residual.length} process(es) left in the run directory`);
  } catch (error) {
    failures.push(`launch error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await mock.close();
    if (!keep) await rm(dir, { recursive: true, force: true });
    else facts.dir = dir;
  }
  return { name: c.name, pass: failures.length === 0, failures, facts };
}

// ---- V6.1 case 8: background_child_isolation ----------------------------------------------------------------------------
const BG_CASE = 'background_child_isolation';
const BG_CHILD_MARKER = 'BGISO_CHILD_MARKER';
const BG_LIMITS = { request: 20000, streamIdle: 1500, deadline: 40000 };
interface ProviderRequest { at: number; who: 'root' | 'child'; step: string; body: string }

/** Loopback OpenAI-compatible provider scripted by the request content: the root assigns, dispatches a background child with
 * the native v2 `subagent` tool and goes idle; the child stalls after one chunk; a root request that carries the v2
 * background failure notice finishes the run. */
async function startScriptedMock(requests: ProviderRequest[]) {
  const sockets = new Set<Socket>();
  let otherRequests = 0, seq = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { otherRequests++; res.writeHead(404).end(); return; }
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: { messages?: Array<{ role: string; content?: unknown; tool_calls?: Array<{ function?: { name?: string } }> }> } = {};
      try { body = JSON.parse(raw); } catch { /* recorded as-is below */ }
      const messages = body.messages ?? [];
      const firstUser = JSON.stringify(messages.find(m => m.role === 'user')?.content ?? '');
      const who: ProviderRequest['who'] = firstUser.includes(BG_CHILD_MARKER) ? 'child' : 'root';
      const all = JSON.stringify(messages);
      const called = (name: string) => messages.some(m => m.role === 'assistant' && m.tool_calls?.some(c => c.function?.name === name));
      const id = `chatcmpl-bg-${++seq}`;
      const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
      const send = (v: object) => res.write(`data: ${JSON.stringify({ ...base, ...v })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      if (who === 'child') {
        requests.push({ at: Date.now(), who, step: 'stall', body: raw });
        send({ choices: [{ index: 0, delta: { role: 'assistant', content: 'working ' }, finish_reason: null }] });
        return; // then silence, socket kept open until the engine aborts it
      }
      let step: string, delta: Record<string, unknown>;
      if (all.includes('Host isolated background child session')) { step = 'final'; delta = { role: 'assistant', content: 'Run finished after the background child was isolated.' }; }
      else if (called('subagent')) { step = 'idle'; delta = { role: 'assistant', content: 'Waiting for the background child.' }; }
      else if (called('ctf_challenge_assign')) {
        step = 'task';
        delta = { role: 'assistant', tool_calls: [{ index: 0, id: `call_${seq}_0`, type: 'function', function: { name: 'subagent', arguments: JSON.stringify({ description: 'background child',
          agent: 'domain-solver', prompt: `${BG_CHILD_MARKER} explore the offline fixture` }) } }] };
      } else {
        step = 'assign';
        delta = { role: 'assistant', tool_calls: [{ index: 0, id: `call_${seq}_0`, type: 'function', function: { name: 'ctf_challenge_assign',
          arguments: JSON.stringify({ role: 'domain-solver', challenge: 'offline' }) } }] };
      }
      requests.push({ at: Date.now(), who, step, body: raw });
      send({ choices: [{ index: 0, delta, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }] });
      send({ choices: [], usage: USAGE });
      res.end('data: [DONE]\n\n');
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('scripted mock provider did not bind');
  return {
    port: address.port,
    get otherRequests() { return otherRequests; },
    get openSockets() { return sockets.size; },
    async close() { for (const s of sockets) s.destroy(); await new Promise<void>(done => server.close(() => done())); }
  };
}

async function runBackgroundIsolationCase(binary: string, keep: boolean): Promise<CaseResult> {
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
  const dir = await mkdtemp(join(tmpdir(), `model-reliability-${BG_CASE}-`));
  const requests: ProviderRequest[] = [];
  const mock = await startScriptedMock(requests);
  const facts: Record<string, unknown> = {};
  try {
    process.env.MODEL_RELIABILITY_MOCK_KEY = 'mock-provider-key-not-a-secret-0001';
    await writeFile(join(dir, 'opencode.json'), JSON.stringify(v2OpenCodeConfig(mock.port)));
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'offline', statement: 'Offline fixture used only for the reliability check.' }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: `model-reliability-${BG_CASE}`, opencode: { configPath: 'opencode.json', binaryPath: binary },
      challenges: 'challenges.json', reference: { enabled: false }, learning: { enabled: false, maxObservableTokens: 1, wallClockMs: 1 },
      budget: { wallClockMs: BG_LIMITS.deadline, maxSteps: 20, maxToolJobs: 1, maxObservableTokens: 200000,
        modelRequestTimeoutMs: BG_LIMITS.request, modelStreamIdleTimeoutMs: BG_LIMITS.streamIdle, maxProviderRetries: 0 }, os: { platform: 'linux' } }));
    const started = Date.now();
    const result = await launch({ profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', allowHostJobs: true, experienceDb: 'isolated',
      deadlineMs: BG_LIMITS.deadline });
    const elapsedMs = Date.now() - started;
    const runDir = join(dir, 'runs', 'run');
    const run = JSON.parse(await readFile(join(runDir, 'state', 'run.json'), 'utf8')) as Record<string, any>;
    const audit = JSON.parse(await readFile(join(runDir, 'evidence', 'control-audit.json'), 'utf8')) as Array<{ seq: number; op: string; allow: boolean; sessionID: string; detail?: any }>;
    for (let i = 0; i < 20 && mock.openSockets > 0; i++) await delay(100);
    const residual = residualProcesses(join(runDir, 'opencode'));
    const isolated = audit.filter(r => r.op === 'model.child_isolated');
    const wakes = audit.filter(r => r.op === 'model.child_isolated.wake');
    const ref: string | undefined = isolated[0]?.detail?.ref ?? undefined;
    const results = audit.filter(r => r.op === 'task.result' && r.detail?.ref === ref);
    const delivered = audit.filter(r => r.op === 'task.delivered' && r.detail?.ref === ref);
    const ignored = audit.filter(r => r.op === 'task.completion.ignored');
    const wakeAt = requests.findIndex(r => r.who === 'root' && r.step === 'final');
    const woken = wakeAt >= 0 ? requests[wakeAt]!.body : '';
    const wokenText = woken.replaceAll('\\"', '"');
    const factsMarker = ref ? new RegExp(`\\[CTF host result facts\\][^\\n]*${ref}`) : null;
    Object.assign(facts, { status: result.status, stopReason: run.stopReason, elapsedMs, providerRequests: requests.length, steps: requests.map(r => `${r.who}:${r.step}`),
      otherProviderRequests: mock.otherRequests, childIsolated: isolated.map(r => ({ mode: r.detail?.mode, reason: r.detail?.reason })), wakeOutcomes: wakes.map(r => r.detail?.outcome),
      taskResults: results.length, taskDelivered: delivered.length, completionIgnored: ignored.length, childIsolatedStops: run.modelReliability?.childIsolatedStops,
      openSockets: mock.openSockets, residualProcesses: residual.length });
    check(result.status === 'completed', `status ${result.status} != completed`);
    check(run.status === 'completed' && run.stopReason === 'completed', `run.json ${run.status}/${run.stopReason} != completed/completed`);
    check(isolated.length === 1 && isolated[0]!.detail?.mode === 'background' && isolated[0]!.detail?.reason === 'child_model_stream_stalled',
      `model.child_isolated ${JSON.stringify(isolated.map(r => r.detail))} != one background child_model_stream_stalled`);
    check(typeof ref === 'string' && /^[a-f0-9-]{36}$/.test(ref), 'isolated execution ref missing');
    check(wakes.length === 1, `model.child_isolated.wake count ${wakes.length} != 1`);
    check(wakes[0]?.detail?.outcome === 'sent' && wakes[0]?.allow === true && wakes[0]?.detail?.ref === ref, `wake ${JSON.stringify(wakes[0]?.detail)} is not outcome sent for ${ref}`);
    check(results.length === 1 && results[0]!.detail?.resultFacts?.reason === 'child_model_stream_stalled', `task.result for ${ref}: ${JSON.stringify(results.map(r => r.detail?.resultFacts?.reason))}`);
    check(delivered.length === 1, `task.delivered for ${ref}: ${delivered.length} != 1`);
    check(ignored.length === 0, `${ignored.length} task.completion.ignored record(s)`);
    check(!!woken, 'no root request after the wake');
    check(!!ref && wokenText.includes('<background-result kind="subagent"') && wokenText.includes(`[ctf:${ref}]`) &&
      wokenText.includes('Host isolated background child session (child_model_stream_stalled)'),
      'woken root request lacks the v2 synthetic notice');
    check(!!factsMarker && factsMarker.test(wokenText), 'woken root request lacks [CTF host result facts] of the same ref');
    check(wakes.length === 1 && delivered.length === 1 && wakes[0]!.seq < delivered[0]!.seq, 'task.delivered precedes the wake record');
    check(mock.openSockets === 0, `${mock.openSockets} mock provider connection(s) still open`);
    check(residual.length === 0, `${residual.length} process(es) left in the run directory`);
  } catch (error) {
    failures.push(`launch error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await mock.close();
    if (!keep) await rm(dir, { recursive: true, force: true });
    else facts.dir = dir;
  }
  return { name: BG_CASE, pass: failures.length === 0, failures, facts };
}

// ---- SF-06 L2 engine behavior probes -----------------------------------------------------------------------------------
interface ProbeRequest { raw: string; messages: Array<{ role?: string; content?: unknown; tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> }> }
interface ProbeReply { text?: string; toolCall?: { name: string; arguments: Record<string, unknown> } }

/** Loopback scripted provider used by the SF-06 probes: one reply per /chat/completions request. */
async function startProbeMock(handler: (request: ProbeRequest, seq: number) => ProbeReply) {
  const sockets = new Set<Socket>();
  const requests: ProbeRequest[] = [];
  let otherRequests = 0, seq = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { otherRequests++; res.writeHead(404).end(); return; }
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: { messages?: ProbeRequest['messages'] } = {};
      try { body = JSON.parse(raw); } catch { /* reported as an empty message list */ }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const request = { raw, messages };
      requests.push(request);
      const current = ++seq;
      let reply: ProbeReply;
      try { reply = handler(request, current); }
      catch (error) { res.writeHead(500).end(error instanceof Error ? error.message : String(error)); return; }
      const id = `chatcmpl-probe-${current}`;
      const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
      const send = (value: object) => res.write(`data: ${JSON.stringify({ ...base, ...value })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const delta = reply.toolCall
        ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${current}_0`, type: 'function', function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.arguments) } }] }
        : { role: 'assistant', content: reply.text ?? '' };
      send({ choices: [{ index: 0, delta, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: reply.toolCall ? 'tool_calls' : 'stop' }] });
      send({ choices: [], usage: USAGE });
      res.end('data: [DONE]\n\n');
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('probe mock provider did not bind');
  return {
    port: address.port,
    requests,
    get otherRequests() { return otherRequests; },
    get openSockets() { return sockets.size; },
    async close() { for (const s of sockets) s.destroy(); await new Promise<void>(done => server.close(() => done())); }
  };
}

async function writeProbeFiles(dir: string, binary: string, input: {
  port: number; profileId: string; config?: unknown; challenges?: unknown;
  limits?: { request?: number; streamIdle?: number; deadline?: number; maxSteps?: number; maxToolJobs?: number; maxObservableTokens?: number };
}) {
  process.env.MODEL_RELIABILITY_MOCK_KEY = 'mock-provider-key-not-a-secret-0001';
  await writeFile(join(dir, 'opencode.json'), JSON.stringify(input.config ?? v2OpenCodeConfig(input.port)));
  await writeFile(join(dir, 'challenges.json'), JSON.stringify(input.challenges ?? { challenges: [{ id: 'offline', statement: 'Offline fixture used only for the reliability check.' }] }));
  const limits = input.limits ?? {};
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: input.profileId, opencode: { configPath: 'opencode.json', binaryPath: binary },
    challenges: 'challenges.json', reference: { enabled: false }, learning: { enabled: false, maxObservableTokens: 1, wallClockMs: 1 },
    budget: { wallClockMs: limits.deadline ?? 30000, maxSteps: limits.maxSteps ?? 20, maxToolJobs: limits.maxToolJobs ?? 2,
      maxObservableTokens: limits.maxObservableTokens ?? 200000, modelRequestTimeoutMs: limits.request ?? 15000,
      modelStreamIdleTimeoutMs: limits.streamIdle ?? 5000, maxProviderRetries: 0 }, os: { platform: 'linux' } }));
}

const isChildRequest = (request: ProbeRequest, marker: string) =>
  request.messages.some(message => message.role === 'user' && JSON.stringify(message.content ?? '').includes(marker));
const calledTool = (request: ProbeRequest, name: string) =>
  request.messages.some(message => message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.some(call => call.function?.name === name));
const hasBackgroundNotice = (request: ProbeRequest) =>
  request.messages.some(message => message.role === 'user' && JSON.stringify(message.content ?? '').includes('<background-result'));
const lastToolResultText = (request: ProbeRequest | undefined) => {
  if (!request) return '';
  const message = [...request.messages].reverse().find(item => item.role === 'tool');
  return typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');
};

async function runPoliciesIsolationProbe(binary: string, keep: boolean): Promise<CaseResult> {
  const name = 'v2_policies_isolation';
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
  const dir = await mkdtemp(join(tmpdir(), `model-reliability-${name}-`));
  const mock = await startProbeMock(() => ({ text: 'Run finished: policy probe.' }));
  const facts: Record<string, unknown> = {};
  try {
    const config = {
      model: `mock/${MODEL}`,
      policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'mock', effect: 'allow' }],
      providers: {
        mock: { package: '@ai-sdk/openai-compatible', name: 'Mock',
          settings: { apiKey: '{env:MODEL_RELIABILITY_MOCK_KEY}', baseURL: `http://127.0.0.1:${mock.port}/v1` }, models: { [MODEL]: { name: 'Mock model' } } },
        blocked: { package: '@ai-sdk/openai-compatible', name: 'Blocked',
          settings: { apiKey: '{env:MODEL_RELIABILITY_MOCK_KEY}', baseURL: 'http://127.0.0.1:1/v1' }, models: { blocked: { name: 'Blocked model' } } }
      }
    };
    await writeProbeFiles(dir, binary, { port: mock.port, profileId: `model-reliability-${name}`, config, limits: { deadline: 20000 } });
    let skillNames: string[] = [], providerIds: string[] = [];
    const result = await launch({ profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', allowHostJobs: true, experienceDb: 'isolated',
      deadlineMs: 20000, onStarted: async ({ client }) => {
        const location = { directory: client.directory };
        const skills = await client.raw.skill.list({ location });
        const providers = await client.raw.provider.list({ location });
        skillNames = skills.data.map(skill => skill.name).sort();
        providerIds = providers.data.map(provider => provider.id).sort();
      } });
    const runDir = join(dir, 'runs', 'run');
    const run = JSON.parse(await readFile(join(runDir, 'state', 'run.json'), 'utf8')) as Record<string, any>;
    for (let i = 0; i < 20 && mock.openSockets > 0; i++) await delay(100);
    const residual = residualProcesses(join(runDir, 'opencode'));
    const expectedSkills = readdirSync(join(REPO, 'product', 'skills'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    Object.assign(facts, { status: result.status, skillNames, expectedSkills, providerIds, providerRequests: mock.requests.length,
      openSockets: mock.openSockets, residualProcesses: residual.length });
    check(result.status === 'completed' && run.status === 'completed', `status ${result.status}/${run.status} != completed`);
    check(JSON.stringify(skillNames) === JSON.stringify(expectedSkills), `skills ${JSON.stringify(skillNames)} != product CTF skills`);
    check(!skillNames.includes('opencode') && !skillNames.includes('report') && !skillNames.includes('browser'), 'built-in skill is visible');
    check(providerIds.includes('mock'), `authorized provider missing: ${JSON.stringify(providerIds)}`);
    check(!providerIds.includes('blocked'), `blocked provider is visible: ${JSON.stringify(providerIds)}`);
    check(mock.requests.length === 1, `providerRequests ${mock.requests.length} != 1`);
    check(mock.otherRequests === 0, `otherProviderRequests ${mock.otherRequests} != 0`);
    check(mock.openSockets === 0, `${mock.openSockets} mock provider connection(s) still open`);
    check(residual.length === 0, `${residual.length} process(es) left in the run directory`);
  } catch (error) {
    failures.push(`probe error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await mock.close();
    if (!keep) await rm(dir, { recursive: true, force: true });
    else facts.dir = dir;
  }
  return { name, pass: failures.length === 0, failures, facts };
}

async function runContextHookFailClosedProbe(binary: string, keep: boolean): Promise<CaseResult> {
  const name = 'v2_context_hook_fail_closed';
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
  const dir = await mkdtemp(join(tmpdir(), `model-reliability-${name}-`));
  // Step 1 uses a live, enabled mock provider and calls a read-only tool to prove the provider and plugin work.
  // Step 2 re-enters `session.hook('context')` with `maxSteps: 1` exhausted, causing the host `model.call` RPC to deny
  // and the plugin to throw inside the context hook; the engine must fail closed with zero second provider request.
  const mock = await startProbeMock(request => {
    if (!calledTool(request, 'ctf_progress_read')) {
      return { toolCall: { name: 'ctf_progress_read', arguments: {} } };
    }
    return { text: 'Second provider request must never be reached.' };
  });
  const facts: Record<string, unknown> = {};
  try {
    await writeProbeFiles(dir, binary, { port: mock.port, profileId: `model-reliability-${name}`, limits: { deadline: 15000, maxSteps: 1 } });
    const result = await launch({ profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', allowHostJobs: true, experienceDb: 'isolated',
      deadlineMs: 15000 });
    const runDir = join(dir, 'runs', 'run');
    const run = JSON.parse(await readFile(join(runDir, 'state', 'run.json'), 'utf8')) as Record<string, any>;
    const audit = JSON.parse(await readFile(join(runDir, 'evidence', 'control-audit.json'), 'utf8')) as Array<{ op: string; allow: boolean; reason?: string }>;
    for (let i = 0; i < 20 && mock.openSockets > 0; i++) await delay(100);
    const residual = residualProcesses(join(runDir, 'opencode'));
    const modelCalls = audit.filter(record => record.op === 'model.call');
    const allowedModelCalls = modelCalls.filter(record => record.allow === true).length;
    const deniedModelCalls = modelCalls.filter(record => record.allow === false);
    Object.assign(facts, { status: result.status, stopReason: run.stopReason, providerRequests: mock.requests.length,
      allowedModelCalls, deniedModelCalls: deniedModelCalls.length, deniedReasons: deniedModelCalls.map(r => r.reason),
      openSockets: mock.openSockets, residualProcesses: residual.length });
    check(modelCalls.length === 2, `model.call audit count ${modelCalls.length} != 2`);
    check(modelCalls[0]?.allow === true, `first model.call was not allowed: ${JSON.stringify(modelCalls[0])}`);
    check(modelCalls[1]?.allow === false && modelCalls[1]?.reason === 'budget denied',
      `second model.call was not denied with reason "budget denied": ${JSON.stringify(modelCalls[1])}`);
    check(mock.requests.length === 1, `providerRequests ${mock.requests.length} != 1 (refused context hook reached provider)`);
    check(run.stopReason === 'budget' && result.status === 'budget_exceeded', `unexpected terminal ${result.status}/${run.stopReason}`);
    check(mock.otherRequests === 0, `otherProviderRequests ${mock.otherRequests} != 0`);
    check(mock.openSockets === 0, `${mock.openSockets} mock provider connection(s) still open`);
    check(residual.length === 0, `${residual.length} process(es) left in the run directory`);
  } catch (error) {
    failures.push(`probe error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await mock.close();
    if (!keep) await rm(dir, { recursive: true, force: true });
    else facts.dir = dir;
  }
  return { name, pass: failures.length === 0, failures, facts };
}

async function runStrictSchemaProbe(binary: string, keep: boolean): Promise<CaseResult> {
  const name = 'v2_strict_schema_unknown_key';
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
  const dir = await mkdtemp(join(tmpdir(), `model-reliability-${name}-`));
  const marker = 'STRICT_PROBE_CHILD';
  const mock = await startProbeMock(request => {
    if (isChildRequest(request, marker)) {
      if (!calledTool(request, 'ctf_package_publish')) {
        return { toolCall: { name: 'ctf_package_publish', arguments: { candidate: { ref: 'x' }, extraction: 'x', unexpected_key: 'x' } } };
      }
      return { text: 'strict schema rejected' };
    }
    if (hasBackgroundNotice(request)) return { text: 'Run finished after strict probe.' };
    if (calledTool(request, 'subagent')) return { text: 'Waiting for child.' };
    if (calledTool(request, 'ctf_challenge_assign')) {
      return { toolCall: { name: 'subagent', arguments: { description: 'strict probe', agent: 'domain-solver', prompt: `${marker} call ctf_package_publish with an unknown key` } } };
    }
    return { toolCall: { name: 'ctf_challenge_assign', arguments: { role: 'domain-solver', challenge: 'offline' } } };
  });
  const facts: Record<string, unknown> = {};
  try {
    await writeProbeFiles(dir, binary, { port: mock.port, profileId: `model-reliability-${name}`, limits: { deadline: 30000, request: 15000, streamIdle: 5000 } });
    const result = await launch({ profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', allowHostJobs: true, experienceDb: 'isolated',
      deadlineMs: 30000 });
    const runDir = join(dir, 'runs', 'run');
    const run = JSON.parse(await readFile(join(runDir, 'state', 'run.json'), 'utf8')) as Record<string, any>;
    const audit = JSON.parse(await readFile(join(runDir, 'evidence', 'control-audit.json'), 'utf8')) as Array<{ op: string; allow: boolean; detail?: any }>;
    for (let i = 0; i < 20 && mock.openSockets > 0; i++) await delay(100);
    const residual = residualProcesses(join(runDir, 'opencode'));
    const childRequests = mock.requests.filter(request => isChildRequest(request, marker));
    const toolResult = lastToolResultText(childRequests[1]);
    const relatedAudit = audit.filter(record => ['tool.before', 'tool.execute', 'tool.after', 'tool.registered'].includes(record.op) &&
      (JSON.stringify(record).includes('ctf_package_publish') || JSON.stringify(record).includes('package.publish')));
    Object.assign(facts, { status: result.status, stopReason: run.stopReason, providerRequests: mock.requests.length, childRequests: childRequests.length,
      childToolResult: toolResult.slice(0, 200), relatedAudit: relatedAudit.length, openSockets: mock.openSockets, residualProcesses: residual.length });
    check(result.status === 'completed' && run.status === 'completed', `status ${result.status}/${run.status} != completed`);
    check(childRequests.length >= 2, `child requests ${childRequests.length} < 2`);
    check(toolResult.includes('denied: argument'), `child tool result ${JSON.stringify(toolResult)} lacks denied: argument`);
    check(relatedAudit.length === 0, `${relatedAudit.length} host audit record(s) for ctf_package_publish (unknown key reached execute.before)`);
    check(mock.otherRequests === 0, `otherProviderRequests ${mock.otherRequests} != 0`);
    check(mock.openSockets === 0, `${mock.openSockets} mock provider connection(s) still open`);
    check(residual.length === 0, `${residual.length} process(es) left in the run directory`);
  } catch (error) {
    failures.push(`probe error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await mock.close();
    if (!keep) await rm(dir, { recursive: true, force: true });
    else facts.dir = dir;
  }
  return { name, pass: failures.length === 0, failures, facts };
}

async function runWorkspaceViewProbe(binary: string, keep: boolean): Promise<CaseResult> {
  const name = 'v2_workspace_view_file_content';
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
  const dir = await mkdtemp(join(tmpdir(), `model-reliability-${name}-`));
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const marker = 'VIEW_PROBE_CHILD';
  const mock = await startProbeMock(request => {
    if (isChildRequest(request, marker)) {
      if (!calledTool(request, 'ctf_workspace_view')) {
        return { toolCall: { name: 'ctf_workspace_view', arguments: { path: 'materials/tiny.png' } } };
      }
      return { text: 'view probe finished' };
    }
    if (hasBackgroundNotice(request)) return { text: 'Run finished after view probe.' };
    if (calledTool(request, 'subagent')) return { text: 'Waiting for child.' };
    if (calledTool(request, 'ctf_challenge_assign')) {
      return { toolCall: { name: 'subagent', arguments: { description: 'view probe', agent: 'domain-solver', prompt: `${marker} view materials/tiny.png` } } };
    }
    return { toolCall: { name: 'ctf_challenge_assign', arguments: { role: 'domain-solver', challenge: 'offline' } } };
  });
  const facts: Record<string, unknown> = {};
  try {
    await writeFile(join(dir, 'tiny.png'), Buffer.from(pngBase64, 'base64'));
    await writeProbeFiles(dir, binary, {
      port: mock.port, profileId: `model-reliability-${name}`,
      challenges: { challenges: [{ id: 'offline', statement: 'Offline fixture used only for the reliability check.', materials: ['tiny.png'] }] },
      limits: { deadline: 30000, request: 15000, streamIdle: 5000 }
    });
    const result = await launch({ profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', allowHostJobs: true, experienceDb: 'isolated',
      deadlineMs: 30000 });
    const runDir = join(dir, 'runs', 'run');
    const run = JSON.parse(await readFile(join(runDir, 'state', 'run.json'), 'utf8')) as Record<string, any>;
    const audit = JSON.parse(await readFile(join(runDir, 'evidence', 'control-audit.json'), 'utf8')) as Array<{ op: string; allow: boolean; detail?: any }>;
    for (let i = 0; i < 20 && mock.openSockets > 0; i++) await delay(100);
    const residual = residualProcesses(join(runDir, 'opencode'));
    const childRequests = mock.requests.filter(request => isChildRequest(request, marker));
    const second = childRequests[1];
    const expectedDataUrl = `data:image/png;base64,${pngBase64}`;
    const hasExactImagePart = (msgs: ProbeRequest['messages']): boolean => {
      for (const msg of msgs) {
        if (!Array.isArray(msg.content)) continue;
        for (const part of msg.content) {
          if (!part || typeof part !== 'object') continue;
          const p = part as Record<string, unknown>;
          const imgUrl = p.image_url && typeof p.image_url === 'object' ? (p.image_url as Record<string, unknown>).url : p.image_url;
          if (p.type === 'image_url' && imgUrl === expectedDataUrl) return true;
          if ((p.type === 'file' || p.type === 'image') && (p.uri === expectedDataUrl || p.url === expectedDataUrl || p.data === pngBase64)) return true;
        }
      }
      return false;
    };
    const imageDelivered = !!second && hasExactImagePart(second.messages);
    const toolResult = lastToolResultText(second);
    const viewAllowed = audit.filter(record => record.op === 'tool.execute' && record.allow === true && JSON.stringify(record).includes('workspace.view')).length;
    const viewDenied = audit.filter(record => record.op === 'tool.execute' && record.allow === false && JSON.stringify(record).includes('workspace.view')).length;
    Object.assign(facts, { status: result.status, stopReason: run.stopReason, providerRequests: mock.requests.length, childRequests: childRequests.length,
      imageDelivered, viewAllowed, viewDenied, toolResult: toolResult.slice(0, 200), openSockets: mock.openSockets, residualProcesses: residual.length });
    check(result.status === 'completed' && run.status === 'completed', `status ${result.status}/${run.status} != completed`);
    check(childRequests.length >= 2, `child requests ${childRequests.length} < 2`);
    check(imageDelivered, 'image file content was not delivered to the next /chat/completions request');
    check(!toolResult.includes('"error"'), `child tool result carries a tool error: ${JSON.stringify(toolResult.slice(0, 200))}`);
    check(viewAllowed === 1 && viewDenied === 0, `workspace.view audit allowed=${viewAllowed} denied=${viewDenied}`);
    check(mock.otherRequests === 0, `otherProviderRequests ${mock.otherRequests} != 0`);
    check(mock.openSockets === 0, `${mock.openSockets} mock provider connection(s) still open`);
    check(residual.length === 0, `${residual.length} process(es) left in the run directory`);
  } catch (error) {
    failures.push(`probe error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await mock.close();
    if (!keep) await rm(dir, { recursive: true, force: true });
    else facts.dir = dir;
  }
  return { name, pass: failures.length === 0, failures, facts };
}

const argv = process.argv.slice(2);
const json = argv.includes('--json');
const keep = argv.includes('--keep');
const only = (() => { const i = argv.indexOf('--case'); return i >= 0 ? new Set(argv[i + 1]?.split(',')) : undefined; })();
const binary = resolveOpenCodeBin();
let versionOutput = 'unavailable';
let version = 'unavailable';
try {
  versionOutput = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim();
  version = parseOpenCodeVersion(versionOutput) ?? versionOutput;
} catch { /* reported below */ }
if (version !== OPENCODE_RUNTIME_VERSION) {
  const reason = `OpenCode ${OPENCODE_RUNTIME_VERSION} required; found ${version}`;
  console.log(json ? JSON.stringify({ pass: false, reason }) : reason);
  process.exit(2);
}
const results: CaseResult[] = [];
for (const c of CASES.filter(c => !only || only.has(c.name))) {
  const r = await runCase(c, binary, keep);
  results.push(r);
  if (!json) console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.name} ${JSON.stringify(r.facts)}${r.failures.length ? `\n  - ${r.failures.join('\n  - ')}` : ''}`);
}
if (!only || only.has(BG_CASE)) {
  const r = await runBackgroundIsolationCase(binary, keep);
  results.push(r);
  if (!json) console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.name} ${JSON.stringify(r.facts)}${r.failures.length ? `\n  - ${r.failures.join('\n  - ')}` : ''}`);
}
const probes: Array<{ name: string; run: (binary: string, keep: boolean) => Promise<CaseResult> }> = [
  { name: 'v2_policies_isolation', run: runPoliciesIsolationProbe },
  { name: 'v2_context_hook_fail_closed', run: runContextHookFailClosedProbe },
  { name: 'v2_strict_schema_unknown_key', run: runStrictSchemaProbe },
  { name: 'v2_workspace_view_file_content', run: runWorkspaceViewProbe }
];
for (const probe of probes.filter(probe => !only || only.has(probe.name))) {
  const r = await probe.run(binary, keep);
  results.push(r);
  if (!json) console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.name} ${JSON.stringify(r.facts)}${r.failures.length ? `\n  - ${r.failures.join('\n  - ')}` : ''}`);
}
const passed = results.filter(r => r.pass).length;
const summary = { opencodeVersion: version, realModelCalls: 0, passed, total: results.length, pass: passed === results.length && results.length > 0, cases: results };
if (json) console.log(JSON.stringify(summary, null, 2));
else console.log(`${passed}/${results.length} scenarios passed`);
process.exit(summary.pass ? 0 : 1);
