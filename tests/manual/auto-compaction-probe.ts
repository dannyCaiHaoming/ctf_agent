/**
 * Pi host-compaction probe: real launch() + managed Pi worker + product host extension + ControlService, driven by a scripted
 * localhost provider and a harmless local HTTP target, so that automatic compaction happens inside one Solver tool loop.
 * ZERO real model calls and no real target. It proves transport and host wiring only, not summary quality, cost or provider
 * acceptance.
 *
 * Scenarios, one run each:
 * - ok: one compaction mid-loop. The first Solver request after it carries the re-anchor (verbatim dispatch text and a full
 *   host projection) next to the summary, later requests extend it byte for byte, every provider response is booked once
 *   (the summary included), and every model call completes.
 * - truncated_summary: the summary ends with finish_reason `length`. Nothing is committed and the Solver sends no further
 *   request: no default compaction and no request on the uncompacted history.
 *
 * Usage: npx tsx tests/manual/auto-compaction-probe.ts [output.json]. Exit code 0 = every check holds.
 */
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../../apps/launcher/src/launch.js';
import { endScriptedCompletion } from './scripted-sse.js';

const outputArg = process.argv.slice(2).find(arg => !arg.startsWith('--'));
const CONTEXT_WINDOW = 100_000, OUTPUT_LIMIT = 8_000;
/** Reported prompt size grows by this per Solver step since the last compaction; product/pi/pi.json reserves 25%. */
const STEP_TOKENS = 20_000, TOOL_STEPS = 6;
/** Text of every tool step, so the history exceeds the product's keepRecentTokens and there is something to summarize. */
const FILLER = 'F'.repeat(24_000);
/** Distinct from every other scripted number, so the booked total shows whether the summary was counted. */
const SUMMARY_USAGE = { prompt_tokens: 4_321, completion_tokens: 321 };
const DISPATCH = 'PROBE_DISPATCH run the local steps one request at a time';
const SUMMARY = '## Goal\n- PROBE_SUMMARY_TEXT';
const REANCHOR = '[CTF host re-anchor after context compaction]';

type Scenario = 'ok' | 'truncated_summary';
interface WireMessage { role: string; content?: unknown; tool_calls?: Array<{ function: { name: string } }> }
interface Wire { kind: 'summary' | 'solver' | 'coordinator'; messages: WireMessage[]; prompt: number; completion: number }
interface CallRecord { role: string; requestKind: string; outcome: string | null }

const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : '').join('\n') : '';

const root = await mkdtemp(join(tmpdir(), 'auto-compaction-probe-'));
const target = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'text/plain' }); response.end('probe-target-body'); });
await new Promise<void>(done => target.listen(0, '127.0.0.1', done));
const targetURL = `http://127.0.0.1:${(target.address() as { port: number }).port}/`;

/** One scripted provider: the Coordinator dispatches one Solver, which makes TOOL_STEPS requests and then reports. */
function scripted(scenario: Scenario, wires: Wire[]) {
  let served = 0, sinceSummary = 0, sequence = 0;
  return createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: WireMessage[]; tools?: Array<{ function: { name: string } }> };
      const offered = (body.tools ?? []).map(tool => tool.function.name);
      const called = body.messages.flatMap(message => message.tool_calls?.map(call => call.function.name) ?? []);
      const kind: Wire['kind'] = JSON.stringify(body.messages).includes('context summarization assistant') ? 'summary'
        : offered.includes('ctf_http_request') ? 'solver' : 'coordinator';
      let content = '', usage = { prompt_tokens: 10, completion_tokens: 5 }, finish = 'stop';
      const calls: Array<{ name: string; args: object }> = [];
      if (kind === 'summary') {
        sinceSummary = 0;
        content = SUMMARY;
        usage = SUMMARY_USAGE;
        if (scenario === 'truncated_summary') finish = 'length';
      } else if (kind === 'solver') {
        usage = { prompt_tokens: ++sinceSummary * STEP_TOKENS, completion_tokens: 50 };
        if (++served > TOOL_STEPS) content = 'PROBE_SOLVER_DONE';
        else {
          content = FILLER;
          calls.push({ name: 'ctf_http_request', args: { url: targetURL, timeout_ms: 3000 } });
        }
      } else if (!called.includes('ctf_challenge_assign')) calls.push({ name: 'ctf_challenge_assign', args: { role: 'domain-solver', challenge: 'X' } });
      else if (!called.includes('subagent')) calls.push({ name: 'subagent', args: { agent: 'domain-solver', description: 'compaction probe solver', prompt: DISPATCH } });
      else content = 'PROBE_COORDINATOR_DONE';
      wires.push({ kind, messages: body.messages, prompt: usage.prompt_tokens, completion: usage.completion_tokens });
      const id = ++sequence;
      const delta = { role: 'assistant', ...(content ? { content } : {}), ...(calls.length ? { tool_calls: calls.map((call, index) => (
        { index, id: `call_${id}_${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) } : {}) };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      endScriptedCompletion(response, { id: `chatcmpl-${id}`, object: 'chat.completion.chunk', created: 1, model: 'scripted' }, delta,
        calls.length ? 'tool_calls' : finish, { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens });
    })().catch(error => response.writeHead(500).end(String(error)));
  });
}

async function runScenario(scenario: Scenario) {
  const wires: Wire[] = [];
  const stub = scripted(scenario, wires);
  await new Promise<void>(done => stub.listen(0, '127.0.0.1', done));
  const dir = await mkdtemp(join(root, `${scenario}-`));
  try {
    await writeFile(join(dir, 'pi.json'), JSON.stringify({ model: 'stub/scripted', enabled_providers: ['stub'], providers: { stub: {
      api: 'openai-completions', baseUrl: `http://127.0.0.1:${(stub.address() as { port: number }).port}/v1`, apiKey: '$PROBE_STUB_KEY',
      models: { scripted: { contextWindow: CONTEXT_WINDOW, maxTokens: OUTPUT_LIMIT } } } } }));
    await writeFile(join(dir, 'input.txt'), 'nonsecret probe material');
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'X', statement: 'compaction probe fixture; no oracle',
      materials: ['input.txt'], target: { protocol: 'http', url: targetURL } }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: `auto-compaction-probe-${scenario}`, challenges: 'challenges.json',
      pi: { configPath: 'pi.json' }, reference: { enabled: false }, os: { platform: 'linux' },
      budget: { wallClockMs: 180_000, maxSteps: 60, maxObservableTokens: 5_000_000, maxToolJobs: 3 } }));
    const result = await launch({ allowHostJobs: true, experienceDb: 'isolated', profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run' });
    const json = async (path: string) => JSON.parse(await readFile(join(dir, 'runs', 'run', path), 'utf8'));
    const state = await json('state/run.json') as { status: string; usageTotal: { input_tokens: number; output_tokens: number } };
    const records = await json('evidence/model-calls.json') as CallRecord[];
    return { status: result.status, state, records, wires };
  } finally {
    stub.closeAllConnections();
    await new Promise<void>(done => stub.close(() => done()));
  }
}

function checksOf(scenario: Scenario, { status, state, records, wires }: Awaited<ReturnType<typeof runScenario>>): Record<string, boolean> {
  const firstSummary = wires.findIndex(wire => wire.kind === 'summary');
  const summaries = wires.filter(wire => wire.kind === 'summary').length;
  const after = wires.slice(firstSummary + 1).filter(wire => wire.kind === 'solver');
  const compactions = records.filter(record => record.requestKind === 'compaction');
  const committed = wires.some(wire => wire.kind !== 'summary' && JSON.stringify(wire.messages).includes('PROBE_SUMMARY_TEXT'));
  if (scenario === 'truncated_summary') return {
    summaryRequested: firstSummary >= 0,
    noSolverRequestAfterFailure: firstSummary >= 0 && after.length === 0,
    nothingCommitted: !committed,
    compactionNotCompleted: compactions.length > 0 && compactions.every(record => record.outcome !== 'completed'),
  };
  const anchored = after[0]?.messages.map(message => textOf(message.content)).find(text => text.startsWith(REANCHOR)) ?? '';
  const sum = (field: 'prompt' | 'completion') => wires.reduce((total, wire) => total + wire[field], 0);
  return {
    // A compaction asks for one summary (split turns included); any summary after the first block would be another compaction.
    oneCompaction: firstSummary >= 0 && wires.slice(firstSummary + summaries).every(wire => wire.kind !== 'summary'),
    summaryCommitted: committed,
    reanchorHasDispatchText: anchored.includes(`Latest dispatch text of this session, verbatim:\n${DISPATCH}`),
    reanchorHasFullProjection: anchored.includes('[CTF investigation context]') && anchored.includes('"mode":"full"'),
    prefixStable: after.length > 1 && after.every((wire, index) => index === 0
      || JSON.stringify(wire.messages.slice(0, after[index - 1]!.messages.length)) === JSON.stringify(after[index - 1]!.messages)),
    everyResponseBookedOnce: state.usageTotal.input_tokens === sum('prompt') && state.usageTotal.output_tokens === sum('completion'),
    everyModelCallCompleted: compactions.length === summaries && records.every(record => record.outcome === 'completed'),
    runCompleted: status === 'completed' && state.status === 'completed',
  };
}

process.env.PROBE_STUB_KEY = 'nonsecret-local-only';
// Any non-loopback request fails at a dead proxy instead of leaving the machine.
process.env.HTTP_PROXY = process.env.HTTPS_PROXY = process.env.ALL_PROXY = 'http://127.0.0.1:9';
process.env.NO_PROXY = '127.0.0.1,localhost';
const scenarios: Record<string, unknown> = {};
let failure: string | undefined;
try {
  for (const scenario of ['ok', 'truncated_summary'] satisfies Scenario[]) {
    const outcome = await runScenario(scenario);
    const checks = checksOf(scenario, outcome);
    const failed = Object.entries(checks).filter(([, holds]) => !holds).map(([name]) => `${scenario}.${name}`);
    if (failed.length) failure = [failure, `checks failed: ${failed.join(', ')}`].filter(Boolean).join('; ');
    scenarios[scenario] = { status: outcome.status, checks, requests: outcome.wires.map(wire => `${wire.kind}:${wire.prompt}`),
      calls: outcome.records.map(record => `${record.role}:${record.requestKind}:${record.outcome}`) };
  }
} catch (error) {
  failure = error instanceof Error ? error.stack ?? error.message : String(error);
} finally {
  target.closeAllConnections();
  await new Promise<void>(done => target.close(() => done()));
}
const report = { probe: 'auto-compaction', status: failure ? 'failed' : 'completed', failure, realModelCalls: 0, scenarios };
const output = outputArg ?? join(root, 'report.json');
await writeFile(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ status: report.status, failure, output }));
process.exit(failure ? 1 : 0);
