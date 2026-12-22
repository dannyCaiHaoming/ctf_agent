/**
 * V21 host-round probe: real OpenCode v2.5.1 engine + real launch() + real product plugin, driven by a scripted localhost provider and a
 * harmless local HTTP target. ZERO real model calls, no real provider, no real challenge target.
 *
 * Proves (transport/lifecycle only): in the real engine a host round sent with session.promptAsync reaches the provider as exactly one new
 * user message, is answered by a new assistant message, and the run goes "start turn with one experiment -> two empty host rounds -> no_progress"
 * with consistent audit and run.json facts. It does NOT prove anything about real model behaviour, cost or solve rate.
 *
 * Scenario: start turn: the Coordinator dispatches one Solver, the Solver makes one http.request and hands back, the Coordinator ends in plain
 * text. Host rounds 1 and 2: the Coordinator only answers in plain text. Expected no-progress count: 0 -> 1 -> 2 -> end.
 *
 * Usage: npx tsx tests/manual/host-round-probe.ts   (OPENCODE_BIN overrides the opencode binary). Prints a compact JSON; exit code 0 = pass.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../../apps/launcher/src/launch.js';

const OPENCODE_BIN = process.env.OPENCODE_BIN || 'opencode';
const root = await mkdtemp(join(tmpdir(), 'v21-round-probe-'));
interface Seen { seq: number; who: string; lastRole: string; lastText: string; calls: string[]; content: string }
const seen: Seen[] = [];
const targetRequests: string[] = [];
let failure: string | undefined;

const target = createServer((q, r) => { targetRequests.push(q.url ?? ''); r.writeHead(200, { 'content-type': 'text/plain' }); r.end('probe-target-body'); });
await new Promise<void>(r => target.listen(0, '127.0.0.1', r));
const targetURL = `http://127.0.0.1:${(target.address() as { port: number }).port}`;

const textOf = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content) ? content.map(p => typeof p?.text === 'string' ? p.text : '').join('\n') : '';
const stub = createServer((q, r) => {
  void (async () => {
    assert(q.url?.endsWith('/chat/completions'));
    const chunks: Buffer[] = []; for await (const c of q) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Array<{ role: string; content?: unknown; tool_calls?: Array<{ function: { name: string } }> }>; tools?: unknown[] };
    const users = body.messages.filter(m => m.role === 'user');
    const who = textOf(users[0]?.content).includes('V21_ROLE_domain-solver') ? 'solver' : 'coordinator';
    const last = body.messages.at(-1)!, lastText = textOf(last.content);
    const toolNames = body.messages.flatMap(m => m.tool_calls?.map(c => c.function.name) ?? []);
    const all = body.messages.map(m => textOf(m.content)).join('\n');
    const calls: Array<{ name: string; args: object }> = []; let content = '';
    if (who === 'solver') {
      if (!toolNames.includes('ctf_http_request')) calls.push({ name: 'ctf_http_request', args: { url: targetURL, timeout_ms: 3000 } });
      else content = 'V21_SOLVER_DONE one request made';
    } else {
      const round = /\[CTF host round (\d+)\]/.exec(last.role === 'user' ? lastText : '');
      if (round) content = `V21_ROUND_${round[1]}_PLAIN_TEXT nothing to dispatch`;
      else if (!toolNames.includes('ctf_challenge_assign')) calls.push({ name: 'ctf_challenge_assign', args: { role: 'domain-solver', challenge: 'X' } });
      else if (!toolNames.includes('subagent')) calls.push({ name: 'subagent', args: { agent: 'domain-solver', description: 'V21 probe solver', prompt: 'V21_ROLE_domain-solver make one request' } });
      else content = all.includes('V21_SOLVER_DONE') ? 'V21_COORDINATOR_DONE plain text' : 'V21_WAIT_FOR_NATIVE_TASK';
    }
    seen.push({ seq: seen.length + 1, who, lastRole: last.role, lastText: lastText.slice(0, 60), calls: calls.map(c => c.name), content });
    const base = { id: `chatcmpl-${seen.length}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'scripted' };
    const delta = calls.length ? { role: 'assistant', tool_calls: calls.map((c, i) => ({ index: i, id: `call_${seen.length}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : { role: 'assistant', content };
    r.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const v of [{ ...base, choices: [{ index: 0, delta, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] },
      { ...base, choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }]) r.write(`data: ${JSON.stringify(v)}\n\n`);
    r.end('data: [DONE]\n\n');
  })().catch(e => { failure = String(e); r.writeHead(500).end('{}'); });
});
await new Promise<void>(r => stub.listen(0, '127.0.0.1', r));

process.env.V21_STUB_KEY = 'nonsecret-local-only';
process.env.HTTP_PROXY = process.env.HTTPS_PROXY = process.env.ALL_PROXY = 'http://127.0.0.1:9'; process.env.NO_PROXY = '127.0.0.1,localhost';
await writeFile(join(root, 'input.txt'), 'nonsecret probe material');
const config = { model: 'stub/scripted', enabled_providers: ['stub'], provider: { stub: { npm: '@ai-sdk/openai-compatible',
  options: { baseURL: `http://127.0.0.1:${(stub.address() as { port: number }).port}/v1`, apiKey: '{env:V21_STUB_KEY}' }, models: { scripted: { limit: { context: 65536, output: 2048 } } } } } };
await writeFile(join(root, 'opencode.json'), JSON.stringify(config));
await writeFile(join(root, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'X', statement: 'V21 probe fixture; no oracle', materials: ['input.txt'], target: { protocol: 'http', url: targetURL } }] }));
await writeFile(join(root, 'profile.json'), JSON.stringify({ profileId: 'v21-probe', challenges: 'challenges.json', opencode: { configPath: 'opencode.json', binaryPath: OPENCODE_BIN }, reference: { enabled: false },
  budget: { wallClockMs: 180_000, maxSteps: 60, maxObservableTokens: 100_000, maxToolJobs: 3 }, os: { platform: 'linux' } }));

const checks: Record<string, unknown> = {};
let exit = 0;
try {
  const result = await launch({ allowHostJobs: true, profile: join(root, 'profile.json'), runsRoot: join(root, 'runs'), runId: 'v21-probe' });
  assert.equal(failure, undefined, `provider script failed: ${failure}`);
  const json = async (rel: string) => JSON.parse(await readFile(join(result.runDir!, rel), 'utf8'));
  const state = await json('state/run.json'), audit = await json('evidence/control-audit.json') as Array<{ op: string; detail?: Record<string, unknown> }>;
  const rootMessages = await json(`evidence/messages-${state.rootSessionId}.json`) as Array<{ info: { role: string; time?: { created?: number } }; parts: Array<{ type: string; text?: string }> }>;

  // 1. Each host round reaches the provider as the new last user message exactly once, in order.
  const roundRequests = (n: number) => seen.filter(s => s.who === 'coordinator' && s.lastRole === 'user' && s.lastText.includes(`[CTF host round ${n}]`));
  assert.equal(roundRequests(1).length, 1, 'round 1 reaches the provider once'); assert.equal(roundRequests(2).length, 1, 'round 2 reaches the provider once');
  assert(roundRequests(1)[0]!.seq < roundRequests(2)[0]!.seq, 'rounds arrive in order');
  assert.equal(seen.filter(s => /\[CTF host round (?!1\]|2\])/.test(s.lastText)).length, 0, 'no other round');

  // 2. In the root session each round message is one user message followed by a new assistant message (one idle is never counted twice).
  const text = (m: (typeof rootMessages)[number]) => m.parts.map(p => p.text ?? '').join('\n');
  const idx = (n: number) => rootMessages.flatMap((m, i) => m.info.role === 'user' && text(m).includes(`[CTF host round ${n}]`) ? [i] : []);
  assert.equal(idx(1).length, 1); assert.equal(idx(2).length, 1); assert(idx(1)[0]! < idx(2)[0]!);
  for (const n of [1, 2]) {
    const next = rootMessages[idx(n)[0]! + 1];
    assert.equal(next?.info.role, 'assistant', `round ${n} is followed by an assistant message`);
    assert(text(next!).includes(`V21_ROUND_${n}_PLAIN_TEXT`), `round ${n} is answered by its own reply`);
  }
  assert.equal(seen.filter(s => s.content.startsWith('V21_ROUND_1_')).length, 1); assert.equal(seen.filter(s => s.content.startsWith('V21_ROUND_2_')).length, 1);

  // 3. Audit and run.json agree.
  const rounds = audit.filter(a => a.op === 'run.round').map(a => a.detail!), ends = audit.filter(a => a.op === 'run.end').map(a => a.detail!);
  assert.equal(rounds.length, 2); assert.deepEqual(rounds.map(r => r.round), [1, 2]); assert.deepEqual(rounds.map(r => r.previousExperiments), [1, 0]);
  assert.deepEqual(rounds.map(r => r.noProgressRounds), [0, 1]);
  assert.equal(ends.length, 1); assert.equal(ends[0]!.endReason, 'no_progress'); assert.equal(ends[0]!.experiments, 1); assert.equal(ends[0]!.rounds, 2); assert.equal(ends[0]!.noProgressRounds, 2);
  assert.equal(state.status, 'completed'); assert.equal(state.stopReason, 'completed'); assert.equal(state.endReason, 'no_progress'); assert.equal(state.hostRounds, 2);
  assert.equal(result.status, 'completed'); assert.equal(result.code, 0);
  assert(targetRequests.length >= 1, 'the solver reached the local target');
  checks.result = { status: result.status, code: result.code, endReason: state.endReason, hostRounds: state.hostRounds, stopReason: state.stopReason };
  checks.rounds = rounds.map(r => ({ round: r.round, mode: r.mode, previousExperiments: r.previousExperiments, noProgressRounds: r.noProgressRounds }));
  checks.runEnd = ends[0];
  checks.providerRequests = seen.length; checks.targetRequests = targetRequests.length; checks.realModelCalls = 0;
} catch (e) {
  exit = 1; checks.error = String(e instanceof Error ? e.message : e); checks.providerTrace = seen.map(s => `${s.seq}:${s.who}:${s.lastRole}:${s.calls.join('+') || s.content.slice(0, 24)}`);
} finally {
  await new Promise<void>(r => { stub.close(() => r()); stub.closeAllConnections(); }); await new Promise<void>(r => { target.close(() => r()); target.closeAllConnections(); });
}
console.log(JSON.stringify({ probe: 'host-round', pass: exit === 0, ...checks }));
process.exit(exit);
