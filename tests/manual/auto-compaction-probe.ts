/**
 * Transport-only probe of OpenCode v2.5.1 automatic compaction inside one tool loop (the shape of a Solver execution).
 * Real engine, scripted localhost provider: zero real model calls, no semantic, cost or provider-acceptance proof.
 *
 * Usage: tsx tests/manual/auto-compaction-probe.ts [--host] [output.json]
 *
 * Default mode: transport only (a probe-owned plugin logs what the hooks and events carry).
 * --host (V20 §5.2): additionally loads the real product plugin (apps/opencode-plugin) against a real ControlService behind the real
 * loopback control RPC. The probe session is bound as the root `coordinator` (no child dispatch is scripted: the engine only ever
 * sees the scripted provider), so "dispatch text" is the text of the session's prompt. Checks: the first request after the compaction
 * carries the dispatch text and the full projection, later requests extend it byte for byte, compaction usage is booked by the host,
 * and no reliability decision (timeout/stall/closure) fires. Still zero real model calls.
 */
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLUGIN_ID, startManagedOpenCode } from '../../packages/opencode-bridge/src/server.js';
import { normalizeV2Messages } from '../../packages/opencode-bridge/src/v2-client.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { startControlRpc } from '../../apps/launcher/src/control-rpc.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';

const HOST = process.argv.includes('--host');
const productPluginDir = join(process.cwd(), 'apps/opencode-plugin');
const outputArg = process.argv.slice(2).find(arg => !arg.startsWith('--'));

const CONTEXT_LIMIT = 100_000, OUTPUT_LIMIT = 8_000, BUFFER = '25%', KEEP_TOKENS = 2_000;
const THRESHOLD = CONTEXT_LIMIT * 0.75;
const STEP_TOKENS = 20_000, TOOL_STEPS = 6;
/** Compaction usage is distinct from every other scripted number, so its presence in a host view is unambiguous. */
const COMPACTION_USAGE = { prompt_tokens: 4_321, completion_tokens: 321 };
const SUMMARY = '## Objective\n- scripted summary\n\n## Work State\n### Active\n- scripted\n\n## Next Move\n1. continue';

type Scenario = 'ok' | 'bad_summary' | 'summary_length' | 'hook_denied';
interface WireMessage { role: string; content?: unknown; reasoning_content?: unknown; tool_calls?: Array<{ id: string }>; tool_call_id?: string }
interface Wire { scenario: string; kind: 'primary' | 'compaction'; maxTokens: number | null; tools: number; messages: number; assistants: number;
  assistantsWithReasoning: number; reasoningMarkers: number; checkpoint: boolean; originalPrompt: boolean; pairingComplete: boolean; reportedPrompt: number; body?: WireMessage[] }

const root = await mkdtemp(join(tmpdir(), 'auto-compaction-probe-'));
const eventsPath = join(root, 'events.jsonl'), pluginDir = join(root, 'plugin');
await writeFile(eventsPath, '');
await mkdir(pluginDir, { recursive: true });
await writeFile(join(pluginDir, 'package.json'), JSON.stringify({ name: '@ctf/auto-compaction-probe', private: true, type: 'module', exports: { '.': './index.js' } }));
await writeFile(join(pluginDir, 'index.js'), `
import {appendFile} from 'node:fs/promises';
import {Plugin} from '@opencode/plugin';
import {Schema} from 'effect';
const log=value=>appendFile(${JSON.stringify(eventsPath)},JSON.stringify(value)+'\\n');
const denied=new Set();
async function setup(ctx){
 const regs=[];
 regs.push(await ctx.tool.transform(editor=>editor.add({name:'probe_step',description:'Local probe step',input:Schema.Struct({}),
   execute:async()=>({content:[{type:'text',text:'TOOL_RESULT '+'x'.repeat(4000)}]})})));
 regs.push(await ctx.session.hook('prompt',async ev=>{if(ev.prompt.text.includes('SCENARIO:hook_denied'))denied.add(ev.sessionID);}));
 regs.push(await ctx.session.hook('context',async ev=>{
   const canonical=await ctx.session.context({sessionID:ev.sessionID});
   await log({hook:'context',sessionID:ev.sessionID,maxTokens:ev.options.maxTokens??null,canonicalTypes:canonical.map(m=>m.type),
     requestShape:ev.messages.map(m=>m.role+':'+(typeof m.content==='string'?m.content:JSON.stringify(m.content)).slice(0,40)),
     trigger:[...canonical].reverse().find(m=>m.type==='user'||m.type==='synthetic')?.id??null});
 }));
 regs.push(await ctx.session.hook('compaction',async ev=>{
   const canonicalAtCompaction=await ctx.session.context({sessionID:ev.sessionID});
   await log({hook:'compaction',sessionID:ev.sessionID,agent:ev.agent,maxTokens:ev.options.maxTokens??null,
     requestShape:ev.messages.map(m=>m.role+':'+(typeof m.content==='string'?m.content:JSON.stringify(m.content)).slice(0,40)),canonicalTypes:canonicalAtCompaction.map(m=>m.type)});
   if(denied.has(ev.sessionID))throw new Error('denied: probe');
   ev.system.push({type:'text',text:'COMPACTION_HOOK_PROJECTION'});
 }));
 const stop=new AbortController();
 const loop=(async()=>{try{for await(const e of ctx.event.subscribe({signal:stop.signal})){
   if(/^session\\.(compaction|usage|execution)/.test(e.type)&&!e.type.endsWith('.delta'))await log({event:e.type,sessionID:e.data?.sessionID,data:{...e.data,text:undefined,native:undefined}});
 }}catch{/* closed */}})();
 return async()=>{stop.abort();await loop;await Promise.allSettled(regs.map(r=>r.dispose()));};
}
export default Plugin.define({id:${JSON.stringify(HOST ? 'ctf-probe-instrumentation' : PLUGIN_ID)},setup});
`);

const wires: Wire[] = [];
const stepsServed = new Map<string, number>(), sinceCompaction = new Map<string, number>();
let sequence = 0, running: Scenario = 'ok';

function send(response: ServerResponse, delta: object, finish: string, usage: { prompt_tokens: number; completion_tokens: number }): void {
  const base = { id: `chatcmpl-${++sequence}`, object: 'chat.completion.chunk', created: 1, model: 'scripted' };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of [{ ...base, choices: [{ index: 0, delta, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
    { ...base, choices: [], usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } }]) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end('data: [DONE]\n\n');
}

const stub = createServer((request, response) => { void (async () => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
  const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: WireMessage[]; max_tokens?: number; max_completion_tokens?: number; tools?: unknown[] };
  const text = JSON.stringify(body.messages);
  // Compaction drops the original prompt, so the running scenario is host state; the hook projection marks every compaction request.
  const scenario = running;
  const compaction = text.includes('COMPACTION_HOOK_PROJECTION');
  const assistants = body.messages.filter(m => m.role === 'assistant');
  const calls = assistants.flatMap(m => m.tool_calls ?? []).map(c => c.id).sort(), results = body.messages.flatMap(m => m.tool_call_id ?? []).sort();
  const grown = (sinceCompaction.get(scenario) ?? 0) + 1;
  const prompt = compaction ? COMPACTION_USAGE.prompt_tokens : grown * STEP_TOKENS;
  wires.push({ scenario, kind: compaction ? 'compaction' : 'primary', maxTokens: body.max_tokens ?? body.max_completion_tokens ?? null, tools: body.tools?.length ?? 0, messages: body.messages.length,
    assistants: assistants.length, assistantsWithReasoning: assistants.filter(m => typeof m.reasoning_content === 'string' && m.reasoning_content.length > 0).length,
    reasoningMarkers: (text.match(/REASONING_MARK/g) ?? []).length, checkpoint: text.includes('<conversation-checkpoint>'), originalPrompt: text.includes('SCENARIO:'),
    pairingComplete: JSON.stringify(calls) === JSON.stringify(results), reportedPrompt: prompt,
    ...(HOST && !compaction && text.includes('<conversation-checkpoint>') ? { body: body.messages } : {}) });
  if (compaction) {
    sinceCompaction.set(scenario, 0);
    send(response, { role: 'assistant', content: scenario === 'bad_summary' ? 'no template here' : SUMMARY }, scenario === 'summary_length' ? 'length' : 'stop', COMPACTION_USAGE);
    return;
  }
  sinceCompaction.set(scenario, grown);
  const served = (stepsServed.get(scenario) ?? 0) + 1;
  stepsServed.set(scenario, served);
  const reasoning_content = `REASONING_MARK ${'r'.repeat(400)}`;
  if (served > TOOL_STEPS) send(response, { role: 'assistant', reasoning_content, content: 'LOCAL_DONE' }, 'stop', { prompt_tokens: prompt, completion_tokens: 50 });
  else send(response, { role: 'assistant', reasoning_content, tool_calls: [{ index: 0, id: `call_${sequence + 1}`, type: 'function', function: { name: 'probe_step', arguments: '{}' } }] },
    'tool_calls', { prompt_tokens: prompt, completion_tokens: 50 });
})().catch(error => response.writeHead(500).end(String(error))); });
await new Promise<void>(done => stub.listen(0, '127.0.0.1', done));

// Any non-loopback request fails at a dead proxy instead of leaving the machine.
process.env.HTTP_PROXY = process.env.HTTPS_PROXY = process.env.ALL_PROXY = 'http://127.0.0.1:9';
process.env.NO_PROXY = '127.0.0.1,localhost';
const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 120_000);
let engine: Awaited<ReturnType<typeof startManagedOpenCode>> | undefined, failure: string | undefined;
const scenarios: Record<string, unknown> = {};
const hostChecks: Record<string, unknown> = {};
// --host: the real ControlService behind the real control RPC; its client is the engine client once the engine is up.
const rpcLog: Array<{ sessionID: string; operation: string; input: unknown; result?: unknown; error?: string }> = [];
let service: ControlService | undefined;
const hostRoot = join(root, 'host');
const rpc = HOST ? await startControlRpc(async (sessionID, operation, input, signal) => {
  try { const result = await service!.handle(sessionID, operation, input, signal); rpcLog.push({ sessionID, operation, input, result }); return result; }
  catch (error) { rpcLog.push({ sessionID, operation, input, error: String(error).slice(0, 200) }); throw error; }
}) : undefined;
try {
  const denyAll = { action: '*', resource: '*', effect: 'deny' } as const;
  engine = await startManagedOpenCode({
    directory: join(root, 'runtime'), binaryPath: process.env.OPENCODE_BIN ?? 'opencode', signal: abort.signal, environment: {},
    // Host mode loads two plugins; only the product one carries the host plugin id and is gated on.
    ...(HOST ? { expectedPluginPaths: [productPluginDir] } : {}),
    config: {
      model: 'stub/deepseek-scripted', update: 'disable', share: 'disabled', snapshots: false, websearch: false,
      compaction: { auto: true, background: false, buffer: BUFFER, keep: { tokens: KEEP_TOKENS } },
      policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'stub', effect: 'allow' }, { action: 'skill.use', resource: '*', effect: 'deny' }],
      plugins: [{ package: pluginDir }, ...(rpc ? [{ package: productPluginDir, options: { controlUrl: rpc.url, controlToken: rpc.token, tools: ['recon.note'] } }] : [])], permissions: [denyAll],
      agents: { [HOST ? 'coordinator' : 'probe']: { mode: 'all', system: 'PROBE_AGENT', permissions: [denyAll, { action: 'probe_step', resource: '*', effect: 'allow' }] }, compaction: { disabled: true } },
      providers: { stub: { package: '@ai-sdk/openai-compatible', settings: { baseURL: `http://127.0.0.1:${(stub.address() as { port: number }).port}/v1`, apiKey: 'local-only' },
        models: { 'deepseek-scripted': { limit: { context: CONTEXT_LIMIT, output: OUTPUT_LIMIT } } } } }
    }
  });
  const client = engine.client;
  const agentName = HOST ? 'coordinator' : 'probe';
  if (HOST) {
    await mkdir(join(hostRoot, 'workspace/X/materials'), { recursive: true });
    service = new ControlService({ client: client as never, runId: 'probe', experienceStore: new ExperienceStore(join(hostRoot, 'experience.sqlite'), []),
      workdir: join(hostRoot, 'opencode'), skillRoot: join(hostRoot, 'skills'), expiresAt: Date.now() + 30 * 60000,
      budget: { maxModelCalls: 200, maxObservableTokens: 5_000_000, maxToolJobs: 3 },
      challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: join(hostRoot, 'workspace/X/materials') }] });
  }
  for (const scenario of (HOST ? ['ok'] : ['ok', 'bad_summary', 'summary_length', 'hook_denied']) satisfies Scenario[]) {
    running = scenario;
    const session = (await client.session.create({ title: scenario, agent: agentName }, { throwOnError: true })).data!;
    if (HOST) {
      service!.bindRoot(session.id);
      await service!.handle(session.id, 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'X' }, callID: 'assign1', messageID: 'm0' });
    }
    let waitError: string | null = null;
    await client.session.promptAsync({ sessionID: session.id, agent: agentName, parts: [{ type: 'text', text: `SCENARIO:${scenario} run the local steps` }] }, { throwOnError: true });
    try { await client.raw.session.wait({ sessionID: session.id }); } catch (error) { waitError = String(error).slice(0, 300); }
    await new Promise(done => setTimeout(done, 200)); // let the event subscription flush
    const listed: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    do {
      const page = await client.raw.message.list({ sessionID: session.id, limit: 100, ...(cursor === undefined ? { order: 'asc' as const } : { cursor }) } as never) as unknown as { data?: unknown[]; cursor?: { next?: string } };
      listed.push(...(page.data ?? []) as Array<Record<string, unknown>>);
      cursor = page.cursor?.next;
    } while (cursor);
    const normalized = normalizeV2Messages(session.id, listed);
    const events = (await readFile(eventsPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>).filter(e => e.sessionID === session.id);
    scenarios[scenario] = {
      waitError, wires: wires.filter(w => w.scenario === scenario),
      listed: listed.map(m => ({ type: m.type, status: m.status, finish: m.finish, outcome: m.outcome, tokens: m.tokens, error: m.error })),
      normalized: normalized.map(m => ({ role: m.info.role, parent: m.info.parentID !== undefined, finish: m.info.finish, input: m.info.tokens?.input ?? null, error: m.info.error?.name })), events
    };
    if (HOST) {
      const checks: Record<string, boolean | string | number> = {};
      const asText = (message: WireMessage) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
      const post = wires.filter(w => w.scenario === scenario && w.kind === 'primary' && w.body);
      const first = post[0];
      const checkpointAt = first?.body?.findIndex(m => m.role === 'user' && asText(m).includes('<conversation-checkpoint>')) ?? -1;
      const checkpointText = first && checkpointAt >= 0 ? asText(first.body![checkpointAt]!) : '';
      const checkpointIDs = new Set(listed.filter(m => m.type === 'compaction').map(m => String(m.id)));
      const anchorCalls = rpcLog.filter(r => r.operation === 'context.prepare' && (r.input as { placement?: string }).placement === 'chat.message' && checkpointIDs.has(String((r.input as { messageID?: string }).messageID)));
      const anchorPrepare = anchorCalls.find(r => (r.result as { text?: string } | null)?.text);
      const projectionText = (anchorPrepare?.result as { text?: string } | undefined)?.text ?? '';
      checks.compactionRequests = wires.filter(w => w.scenario === scenario && w.kind === 'compaction').length;
      checks.postCompactionRequests = post.length;
      checks.firstRequestHasAnchor = checkpointText.includes('[CTF host re-anchor after context compaction]');
      checks.firstRequestHasDispatchText = checkpointText.includes(`SCENARIO:${scenario} run the local steps`);
      checks.projectionLength = projectionText.length;
      checks.firstRequestHasFullProjection = projectionText.length > 0 && checkpointText.includes(projectionText);
      // Prefix stability: each later request starts with the previous request's messages, byte for byte (cache-friendly append-only).
      const digest = (messages: WireMessage[]) => createHash('sha256').update(JSON.stringify(messages)).digest('hex').slice(0, 12);
      checks.prefixStable = post.length > 0 && post.every((w, i) => i === 0 || digest(w.body!.slice(0, post[i - 1]!.body!.length)) === digest(post[i - 1]!.body!));
      checks.anchorPrepareCalls = anchorCalls.length;
      checks.compactionMessages = checkpointIDs.size;
      // Host accounting: the session's messages plus compactions go through the same observeUsage path as the final export.
      const exported = await client.session.messages({ sessionID: session.id });
      service!.observeUsage(session.id, exported.data, exported.compactions ?? []);
      const usage = service!.usageSnapshot().sessions[session.id];
      checks.usageInput = usage?.input ?? -1;
      checks.usageAvailability = String(usage?.availability);
      checks.compactionUsageBooked = (usage?.input ?? 0) >= COMPACTION_USAGE.prompt_tokens && (usage?.output ?? 0) >= COMPACTION_USAGE.completion_tokens
        && exported.compactions?.some(c => c.status === 'completed' && c.tokens?.input === COMPACTION_USAGE.prompt_tokens) === true;
      // No reliability misjudgement: every settled model call completed, nothing stopped or isolated, no closure.
      const records = service!.modelReliability.snapshot().filter(r => r.sessionID === session.id);
      checks.recordOutcomes = [...new Set(records.map(r => String(r.outcome)))].join(',');
      checks.compactionRecords = records.filter(r => r.requestKind === 'compaction').length;
      checks.noMisjudgement = records.every(r => r.outcome === 'completed' || r.outcome === null) && !service!.audit.some(r => r.op === 'solver.closure' || /stop|isolat/.test(r.op) && /model|reliab/.test(r.op));
      checks.rpcErrors = rpcLog.filter(r => r.error).length;
      hostChecks[scenario] = { checks, rpcErrors: [...new Set(rpcLog.filter(r => r.error).map(r => `${r.operation}(${(r.input as { tool?: string }).tool ?? ''}): ${r.error}`))] };
    }
  }
} catch (error) { failure = error instanceof Error ? error.stack ?? error.message : String(error); process.exitCode = 1; }
finally {
  clearTimeout(timer);
  await engine?.close();
  stub.closeAllConnections();
  await new Promise<void>(done => stub.close(() => done()));
  await rpc?.close();
  await service?.stopAll('probe done');
}
// Host mode self-asserts: every boolean check must hold, and exactly one compaction must have been anchored.
const failedChecks = Object.entries(hostChecks).flatMap(([name, value]) => Object.entries((value as { checks: Record<string, unknown> }).checks)
  .filter(([key, v]) => v === false || (key === 'anchorPrepareCalls' && v !== 1)).map(([key]) => `${name}.${key}`));
if (failedChecks.length) { failure ??= `host checks failed: ${failedChecks.join(', ')}`; process.exitCode = 1; }
const report = { status: failure ? 'failed' : 'completed', failure, engineVersion: engine?.version, realModelCalls: 0, mode: HOST ? 'host (real product plugin + real ControlService)' : 'transport', threshold: THRESHOLD, scenarios, ...(HOST ? { hostChecks } : {}) };
const output = outputArg ?? join(root, 'report.json');
await writeFile(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ status: report.status, failure, output }));
