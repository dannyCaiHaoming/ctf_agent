import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launch } from '../../apps/launcher/src/launch.js';
import { EngineEvents } from '../../apps/launcher/src/launch/engine-events.js';
import { RunState } from '../../apps/launcher/src/launch/run-state.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// WP-5B：launcher 接上真實受管 Pi Worker。全部離線：127.0.0.1 的腳本化供應商，不呼叫真實模型、不啟動容器。

const temp = useTempCleanup();
const KEY = 'synthetic-loopback-key';
beforeEach(() => {
  vi.stubEnv('PI_OFFLINE', '1');
  vi.stubEnv('PI_LAUNCH_TEST_KEY', KEY);
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) { vi.stubEnv(name, ''); vi.stubEnv(name.toLowerCase(), ''); }
});
afterEach(() => { vi.unstubAllEnvs(); });

interface ProviderMessage { role: string; content?: unknown; tool_calls?: Array<{ function: { name: string } }>; reasoning_content?: string }
interface ProviderBody {
  messages: ProviderMessage[];
  tools?: Array<{ function: { name: string } }>;
  thinking?: unknown;
  reasoning_effort?: unknown;
}
interface Seen { who: 'coordinator' | 'solver' | 'summary'; body: ProviderBody }
/** 一次供應商回覆；`hang` 不回任何位元組，`delayMs` 之後整個回覆一次送出。 */
interface ProviderReply { call?: { name: string; args: Record<string, unknown> }; text?: string; reasoning?: string; promptTokens?: number; delayMs?: number; hang?: boolean }
type Script = (request: Seen) => ProviderReply;

const SOLVER_MARKER = 'PI_LAUNCH_SOLVER_TASK';
const called = (body: ProviderBody, name: string) => body.messages.some(message => message.tool_calls?.some(call => call.function.name === name));
/** coordinator 指派、派一個背景 solver、之後以一段文字收尾。 */
const dispatchOnce = (body: ProviderBody): ProviderReply => !called(body, 'ctf_challenge_assign')
  ? { call: { name: 'ctf_challenge_assign', args: { role: 'domain-solver', challenge: 'offline' } } }
  : !called(body, 'subagent') ? { call: { name: 'subagent', args: { agent: 'domain-solver', description: 'offline task', prompt: `${SOLVER_MARKER} report back` } } }
    : { text: 'done' };
/** solver 直接回一段文字。 */
const simpleScript: Script = ({ who, body }) => (who === 'solver' ? { text: 'nothing further to check' } : dispatchOnce(body));

function classify(body: ProviderBody): Seen['who'] {
  // Pi 的摘要請求把整段對話放進 user 訊息（含 solver 標記），所以先認摘要。
  if (JSON.stringify(body.messages[0]?.content ?? '').includes('context summarization assistant')) return 'summary';
  return JSON.stringify(body.messages.find(message => message.role === 'user')?.content ?? '').includes(SOLVER_MARKER) ? 'solver' : 'coordinator';
}

function writeReply(body: { id: string; reply: ProviderReply }): string {
  const { id, reply } = body;
  const event = (choice: object, extra: object = {}) =>
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, ...choice }], ...extra })}\n\n`;
  const delta = reply.call
    ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: { name: reply.call.name, arguments: JSON.stringify(reply.call.args) } }] }
    : { role: 'assistant', content: reply.text ?? '' };
  const promptTokens = reply.promptTokens ?? 10;
  const thinking = reply.reasoning ? event({ delta: { role: 'assistant', reasoning_content: reply.reasoning }, finish_reason: null }) : '';
  return `${thinking}${event({ delta, finish_reason: null })}${event({ delta: {}, finish_reason: reply.call ? 'tool_calls' : 'stop' },
    { usage: { prompt_tokens: promptTokens, completion_tokens: 3, total_tokens: promptTokens + 3 } })}data: [DONE]\n\n`;
}

async function startProvider(script: Script) {
  const seen: Seen[] = [];
  let hungClosed = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ProviderBody;
      const entry: Seen = { who: classify(body), body };
      seen.push(entry);
      const reply = script(entry);
      if (reply.hang) { response.on('close', () => { hungClosed += 1; }); return; }
      const id = `c${seen.length}`;
      const send = () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(writeReply({ id, reply }));
      };
      if (reply.delayMs) setTimeout(send, reply.delayMs); else send();
    });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  temp.register(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, hungClosed: () => hungClosed };
}

interface RunOptions { budget?: Record<string, unknown>; contextWindow?: number }

function writeRunFiles(baseUrl: string, options: RunOptions): string {
  const root = temp.tempDir('pi-launch-');
  const write = (name: string, value: unknown) => writeFileSync(join(root, name), JSON.stringify(value));
  write('pi.json', {
    model: 'mock/m#off', agents: { 'domain-solver': { model: 'mock/m#high' } },
    providers: { mock: { api: 'openai-completions', baseUrl, apiKey: '$PI_LAUNCH_TEST_KEY', compat: { supportsStore: false, thinkingFormat: 'deepseek', supportsReasoningEffort: false },
      models: { m: { reasoning: true, contextWindow: options.contextWindow ?? 65_536, maxTokens: 2048 } } } }
  });
  write('challenges.json', { challenges: [{ id: 'offline', statement: 'Offline fixture for the launcher test.' }] });
  write('profile.json', { profileId: 'pi-launch', challenges: 'challenges.json', pi: { configPath: 'pi.json' },
    reference: { enabled: false }, learning: { enabled: false, maxObservableTokens: 1, wallClockMs: 1 },
    budget: { wallClockMs: 90_000, maxSteps: 20, maxObservableTokens: 100_000, maxToolJobs: 1, ...options.budget }, os: { platform: 'linux' } });
  return root;
}

interface AuditEntry { at: number; sessionID: string; op: string; detail?: Record<string, unknown> }

/** 一次完整的離線 run：供應商照腳本回覆，回傳結果與讀取證據的工具。 */
async function runOffline(script: Script, options: RunOptions = {}) {
  const provider = await startProvider(script);
  const root = writeRunFiles(provider.baseUrl, options);
  const result = await launch({ profile: join(root, 'profile.json'), runsRoot: join(root, 'runs'), runId: 'run', allowHostJobs: true, experienceDb: 'isolated' });
  const read = (name: string) => JSON.parse(readFileSync(join(result.runDir!, name), 'utf8'));
  const audit = read('evidence/control-audit.json') as AuditEntry[];
  return { provider, result, read, entries: (op: string) => audit.filter(entry => entry.op === op) };
}

/** 本測試行程直接啟動、仍存活的受管 Worker（launcher 只支援 Linux）。 */
const workerPids = (): number[] => readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number).filter(pid => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('worker-entry')
      && Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[1]) === process.pid;
  } catch { return false; }
});

/** 請求裡帶完成通知的非 system 訊息。 */
const noticesIn = (body: ProviderBody) => body.messages
  .filter(message => message.role !== 'system' && JSON.stringify(message.content ?? '').includes('<background-result'))
  .map(message => JSON.stringify(message.content));

describe('launcher 搭真實受管 Pi Worker', () => {
  it('派背景 solver、收完成通知後結案；各角色的思考層級實際送到供應商', async () => {
    const { provider, result, read, entries } = await runOffline(simpleScript);

    expect(result).toMatchObject({ status: 'completed', code: 0 });
    const run = read('state/run.json');
    expect(run).toMatchObject({ status: 'completed', stopReason: 'completed', thinkingLevels: { coordinator: 'off', 'domain-solver': 'high' },
      configuredAgentModels: { 'domain-solver': 'mock/m#high' } });
    expect(typeof run.piVersion).toBe('string');
    expect(entries('task.completion').map(entry => entry.detail?.state)).toEqual(['completed']);
    expect(entries('task.delivered')).toHaveLength(1);

    const solver = provider.seen.filter(request => request.who === 'solver');
    const coordinator = provider.seen.filter(request => request.who === 'coordinator');
    expect(solver).toHaveLength(1);
    for (const request of solver) expect(request.body.thinking).toEqual({ type: 'enabled' });
    for (const request of coordinator) expect(request.body.thinking).toEqual({ type: 'disabled' });
    for (const request of provider.seen) expect(request.body).not.toHaveProperty('reasoning_effort');
    // 只有 coordinator 拿得到派工工具；兩者都沒有 Pi 內建的檔案與 shell 工具。
    const tools = (request: Seen) => request.body.tools?.map(tool => tool.function.name) ?? [];
    expect(tools(coordinator[0]!)).toContain('subagent');
    expect(tools(solver[0]!)).not.toContain('subagent');
    for (const request of provider.seen) for (const name of ['read', 'bash', 'write', 'edit']) expect(tools(request)).not.toContain(name);
  }, 120_000);

  it('多輪加工具歷史：每個請求的 thinking 依角色層級，工具呼叫、結果與推理內容原樣回送', async () => {
    const reasoning = 'list the workspace before answering';
    const { provider, result } = await runOffline(request => (request.who !== 'solver' ? simpleScript(request)
      : called(request.body, 'ctf_workspace_list') ? { text: 'nothing further to check' }
        : { reasoning, call: { name: 'ctf_workspace_list', args: {} } }));
    expect(result).toMatchObject({ status: 'completed', code: 0 });

    const solver = provider.seen.filter(request => request.who === 'solver');
    const coordinator = provider.seen.filter(request => request.who === 'coordinator');
    expect(solver).toHaveLength(2);
    expect(coordinator.length).toBeGreaterThanOrEqual(3);
    for (const request of solver) expect(request.body.thinking).toEqual({ type: 'enabled' });
    for (const request of coordinator) expect(request.body.thinking).toEqual({ type: 'disabled' });
    for (const request of provider.seen) expect(request.body).not.toHaveProperty('reasoning_effort');
    // coordinator 的後續請求帶著它先前的工具呼叫；solver 第二輪帶著工具呼叫、結果與上一輪的推理內容。
    expect(called(coordinator.at(-1)!.body, 'subagent')).toBe(true);
    const history = solver[1]!.body.messages;
    const attempt = history.find(message => message.role === 'assistant')!;
    expect(attempt.tool_calls?.map(call => call.function.name)).toEqual(['ctf_workspace_list']);
    expect(attempt.reasoning_content).toBe(reasoning);
    const results = history.filter(message => message.role === 'tool');
    expect(results).toHaveLength(1);
    expect(JSON.stringify(results[0]!.content)).not.toContain('denied:');
  }, 120_000);
});

describe('launcher 搭真實受管 Pi Worker：子代理隔離與喚醒', () => {
  /** 子代理的串流停住（供應商永遠不回它），父會話收到任何完成通知就收尾。 */
  const isolationScript = (options: { finalPromptTokens?: number; summaryDelayMs?: number } = {}): Script => ({ who, body }) => {
    if (who === 'solver') return { hang: true };
    if (who === 'summary') return { text: 'Earlier turns: one domain-solver was dispatched.', delayMs: options.summaryDelayMs };
    if (noticesIn(body).length) return { text: 'noted' };
    const reply = dispatchOnce(body);
    // 大的收尾回覆讓父會話超過壓縮門檻：下一則訊息送達前先壓縮，摘要回覆刻意延遲。
    return reply.call || options.finalPromptTokens === undefined ? reply : { text: 'x'.repeat(100_000), promptTokens: options.finalPromptTokens };
  };
  const compacting = (summaryDelayMs: number) => isolationScript({ finalPromptTokens: 160_000, summaryDelayMs });
  const bigBudget = { maxSteps: 30, maxObservableTokens: 2_000_000 };
  const lastCoordinator = (seen: Seen[]) => seen.filter(request => request.who === 'coordinator').at(-1)!.body;

  it('背景子代理串流停住：宿主隔離並喚醒閒置的父會話一次，通知只送達一次，不留 Worker 與連線', async () => {
    const { provider, result, entries } = await runOffline(isolationScript(), { budget: { modelStreamIdleTimeoutMs: 3_000 } });

    expect(result).toMatchObject({ status: 'completed', code: 0 });
    const isolated = entries('model.child_isolated');
    expect(isolated).toHaveLength(1);
    expect(isolated[0]!.detail).toMatchObject({ mode: 'background', reason: 'child_model_stream_stalled' });
    expect(entries('model.child_isolated.wake').map(entry => entry.detail?.outcome)).toEqual(['sent']);
    expect(entries('task.result')).toHaveLength(1);
    expect(entries('task.delivered')).toHaveLength(1);
    expect(entries('task.completion.ignored')).toEqual([]);

    const notices = noticesIn(lastCoordinator(provider.seen));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Host isolated background child session (child_model_stream_stalled)');
    expect(notices[0]).toContain(`[ctf:${isolated[0]!.detail!.ref as string}]`);
    await vi.waitFor(() => expect(provider.hungClosed()).toBe(1));
    expect(workerPids()).toEqual([]);
  }, 120_000);

  it('引擎失敗通知先送達時，宿主喚醒被拒、父會話只留一則通知；gate 帳本記下逾時', async () => {
    // 子代理等不到回應標頭：gate 逾時讓引擎先發失敗通知，父會話為它壓縮的期間宿主已經隔離並排入自己的喚醒。
    const { provider, result, read, entries } = await runOffline(compacting(3_500), { budget: { ...bigBudget, modelHeaderTimeoutMs: 5_000 }, contextWindow: 200_000 });

    expect(result).toMatchObject({ status: 'completed', code: 0 });
    expect(provider.seen.some(request => request.who === 'summary')).toBe(true);
    const isolated = entries('model.child_isolated');
    expect(isolated).toHaveLength(1);
    expect(isolated[0]!.detail).toMatchObject({ mode: 'background', reason: 'child_model_stream_stalled' });
    expect(entries('model.child_isolated.wake').map(entry => entry.detail?.outcome)).toEqual(['already_delivered']);
    expect(entries('task.completion.ignored').map(entry => entry.detail?.reason)).toEqual(['already delivered before host wake']);
    expect(entries('task.result')).toHaveLength(1);
    expect(entries('task.delivered')).toHaveLength(1);

    const notices = noticesIn(lastCoordinator(provider.seen));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('The subagent run failed and returned no final report');
    expect(notices[0]).not.toContain('Host isolated');

    // 控制面只拿到固定代碼；逾時的來源與細節由 gate 帳本補上。
    const ledgers = read('evidence/gate-ledger.json') as Record<string, { requests: unknown[]; compactions: Array<{ status: string }> }>;
    expect(ledgers[isolated[0]!.sessionID]!.requests).toMatchObject([
      { requestKind: 'primary', status: 'failed', refusalCode: 'gate_deadline', timeoutSource: 'header_timeout', detail: 'header_timeout expired' }]);
    expect(ledgers[read('state/run.json').rootSessionId as string]!.compactions.map(compaction => compaction.status)).toContain('completed');
    expect(JSON.stringify(ledgers)).not.toContain(KEY);
  }, 120_000);

  it('喚醒前父會話要壓縮且摘要超過 4 秒：預設喚醒時限內仍記為 sent', async () => {
    const { provider, result, entries } = await runOffline(compacting(6_000), { budget: { ...bigBudget, modelStreamIdleTimeoutMs: 3_000 }, contextWindow: 200_000 });

    expect(result).toMatchObject({ status: 'completed', code: 0 });
    expect(provider.seen.some(request => request.who === 'summary')).toBe(true);
    const [isolated] = entries('model.child_isolated');
    const wakes = entries('model.child_isolated.wake');
    expect(wakes.map(entry => entry.detail?.outcome)).toEqual(['sent']);
    expect(wakes[0]!.at - isolated!.at).toBeGreaterThan(4_000);
    expect(entries('task.result')).toHaveLength(1);
    expect(entries('task.delivered')).toHaveLength(1);
    const notices = noticesIn(lastCoordinator(provider.seen));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Host isolated background child session (child_model_stream_stalled)');
  }, 120_000);
});

describe('受理後失敗與 Worker 結束的處置', () => {
  const events = () => {
    const state = new RunState([]);
    state.rootId = 'root';
    return { state, events: new EngineEvents(state) };
  };
  const delivery = (messageID: string) => ({ type: 'delivery_failed', sessionID: 'root', messageID, error: 'refused' }) as const;
  const lost = (reason: 'rejected' | 'exhausted' | 'unexpected', parentID = 'root', error = 'gone') =>
    ({ type: 'completion_notice_failed', parentID, childID: 'child', messageID: 'msg_n', attempts: 3, reason, error }) as const;

  it('只有啟動器送出的根訊息寫入失敗才讓 run 失敗', () => {
    const { events: tracker } = events();
    tracker.onRuntimeEvent(delivery('msg_other'));
    expect(tracker.failure).toBeUndefined();
    tracker.sent('msg_root');
    tracker.onRuntimeEvent(delivery('msg_root'));
    expect(tracker.failure).toBe('engine refused a host message after accepting it: refused');
  });

  it('根會話的完成通知遺失讓 run 失敗；三種控制面已處理的拒收與其他父會話不算', () => {
    const { events: tracker } = events();
    for (const reply of ['denied: duplicate completion', 'denied: completion superseded', 'denied: run stopped']) {
      tracker.onRuntimeEvent(lost('rejected', 'root', reply));
    }
    tracker.onRuntimeEvent(lost('rejected', 'nested', 'denied: completion correlation'));
    tracker.onRuntimeEvent(lost('exhausted', 'nested'));
    expect(tracker.failure).toBeUndefined();
    tracker.onRuntimeEvent(lost('exhausted'));
    tracker.onRuntimeEvent(lost('unexpected'));
    expect(tracker.failure).toBe('completion notice of a subagent was lost (exhausted): gone');
  });

  it('控制面其他拒收（對不上派工等）代表父會話收不到結果：run 失敗', () => {
    for (const reply of ['denied: completion correlation', 'denied: completion superseded by something else', 'duplicate completion', 'gone']) {
      const { events: tracker } = events();
      tracker.onRuntimeEvent(lost('rejected', 'root', reply));
      expect(tracker.failure, reply).toBe(`completion notice of a subagent was lost (rejected): ${reply}`);
    }
  });

  it('Worker 意外結束讓 run 失敗', () => {
    const { events: tracker } = events();
    tracker.workerExited({ code: null, signal: 'SIGKILL', detail: 'worker gone' });
    expect(tracker.failure).toBe('managed Pi worker exited (SIGKILL): worker gone');
  });
});
