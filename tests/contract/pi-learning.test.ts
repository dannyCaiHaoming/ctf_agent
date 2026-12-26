import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { translatePiConfig, type StartManagedPiOptions } from '@ctf/pi-bridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { learnEpisodes, prepareEpisodeInput } from '../../apps/launcher/src/episode-learning.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// WP-5C：題後學習接上真實受管 Pi Worker 與學習專用 extension。全部離線：127.0.0.1 的腳本化供應商，不呼叫真實模型。

const temp = useTempCleanup();
const KEY = 'synthetic-learning-key';
/** 觀測點：控制面每次 `model.call` 的結果；`pollDelayMs` 讓宿主晚一點輪詢訊息，Worker 的後續嘗試先發生完。 */
const rig = vi.hoisted(() => ({ admissions: [] as string[], pollDelayMs: 0 }));
vi.mock('../../apps/launcher/src/control-rpc.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../apps/launcher/src/control-rpc.js')>();
  return { ...actual, startControlRpc: (handler: Parameters<typeof actual.startControlRpc>[0], options?: Parameters<typeof actual.startControlRpc>[1]) =>
    actual.startControlRpc(async (...call) => {
      const admission = call[1] === 'model.call';
      try {
        const result = await handler(...call);
        if (admission) rig.admissions.push('admitted');
        return result;
      } catch (error) {
        if (admission) rig.admissions.push((error as Error).message);
        throw error;
      }
    }, options) };
});
vi.mock('@ctf/pi-bridge', async importOriginal => {
  const actual = await importOriginal<typeof import('@ctf/pi-bridge')>();
  return { ...actual, startManagedPi: async (options: StartManagedPiOptions) => {
    const engine = await actual.startManagedPi(options);
    const session = engine.client.session, messages = session.messages.bind(session);
    session.messages = async (...args) => { if (rig.pollDelayMs) await delay(rig.pollDelayMs); return messages(...args); };
    return engine;
  } };
});
beforeEach(() => {
  vi.stubEnv('PI_OFFLINE', '1');
  vi.stubEnv('PI_LEARNING_TEST_KEY', KEY);
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) { vi.stubEnv(name, ''); vi.stubEnv(name.toLowerCase(), ''); }
  rig.admissions.length = 0;
  rig.pollDelayMs = 0;
});
afterEach(() => { vi.unstubAllEnvs(); });

interface ProviderBody {
  messages: Array<{ role: string; content?: unknown }>;
  tools?: unknown[];
  tool_choice?: unknown;
  thinking?: unknown;
  reasoning_effort?: unknown;
  max_tokens?: number;
}
interface Seen { authorization: string | undefined; body: ProviderBody }

const chunk = (choice: object, extra: object = {}) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, ...choice }], ...extra })}\n\n`;
/** 一段思考加一段文字；`completion_tokens` 含 1 個 reasoning token。 */
const stream = (text: string) => [
  chunk({ delta: { role: 'assistant', reasoning_content: 'weighing the sources' }, finish_reason: null }),
  chunk({ delta: { content: text }, finish_reason: null }),
  chunk({ delta: {}, finish_reason: 'stop' }, { usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, completion_tokens_details: { reasoning_tokens: 1 } } }),
  'data: [DONE]\n\n',
].join('');

/** 只呼叫一個虛構工具的回覆。 */
const toolCallStream = (name: string) => [
  chunk({ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_synthetic', type: 'function', function: { name, arguments: '{}' } }] }, finish_reason: null }),
  chunk({ delta: {}, finish_reason: 'tool_calls' }, { usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }),
  'data: [DONE]\n\n',
].join('');

/** `reply` 回傳 `undefined` 代表不回任何位元組，直到對端放棄連線；`{ tool }` 代表只回一個工具呼叫。 */
async function startProvider(reply: (body: ProviderBody) => string | { tool: string } | undefined) {
  const seen: Seen[] = [];
  let abandoned = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (data: Buffer) => chunks.push(data));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ProviderBody;
      seen.push({ authorization: request.headers.authorization, body });
      const text = reply(body);
      if (text === undefined) { response.on('close', () => { abandoned += 1; }); return; }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(typeof text === 'string' ? stream(text) : toolCallStream(text.tool));
    });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  temp.register(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, abandoned: () => abandoned };
}

/** 一份待學習的 episode 與指向腳本化供應商的外部設定。 */
function fixture(baseUrl: string, model = 'mock/m', thinkingLevelMap?: Record<string, string | null>) {
  const root = temp.tempDir('pi-learning-'), store = new ExperienceStore(join(root, 'memory.sqlite'));
  temp.register(() => store.close());
  const episode = store.saveDraft({
    run_id: 'A', challenge_id: 'X', outcome: 'unknown', outcome_ref: ['unknown receipt'], end_reason: 'completed',
    input: {
      sources: [{ ref: 'recon:1', content: { id: 1, sequence: 1, kind: 'tool', tool: 'http.request', status: 'completed', args_json: { method: 'GET', url: 'https://app.example.test/a' }, result_json: { status: 403 } } }],
      experience_refs: [],
    },
  });
  const source = (prepareEpisodeInput(episode) as { sources: Array<{ ref: string }> }).sources[0]!.ref;
  const config = translatePiConfig({
    model,
    providers: { mock: { api: 'openai-completions', baseUrl, apiKey: '$PI_LEARNING_TEST_KEY', compat: { supportsStore: false, thinkingFormat: 'deepseek', supportsReasoningEffort: false },
      models: { m: { reasoning: true, contextWindow: 100_000, maxTokens: 8000, ...(thinkingLevelMap ? { thinkingLevelMap } : {}) } } } },
  }, process.env);
  const directory = join(root, 'learning');
  const run = (wallClockMs = 30_000) => learnEpisodes({ store, episodes: [episode], directory, config, budget: { maxObservableTokens: 100_000, wallClockMs } });
  return { store, episode, source, directory, run };
}

/** 依提示詞標記回 episode 或 lesson 的 JSON。 */
const learningReply = (source: () => string) => (body: ProviderBody): string =>
  JSON.stringify(body.messages.filter(message => message.role === 'user').at(-1)?.content).includes('CTF_MEMORY_LESSON')
    ? JSON.stringify({ lessons: [{ title: 'denied listing', tags: ['http'], when: 'a listing answers 403', steps: ['record the status'], checks: ['status observed'], avoid: ['assume access'], limits: ['one observation'] }] })
    : JSON.stringify({ summary: 'listing was denied', tech_tags: ['http'], steps: [{ stage: 'recon', action: 'request listing', observation: '403', reason: 'map access', source_refs: [source()] }], failed_paths: [], unresolved: [], experience_refs: [] });

/** 本測試行程直接啟動、仍存活的受管 Worker（launcher 只支援 Linux）。 */
const workerPids = (): number[] => readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number).filter(pid => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('worker-entry')
      && Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[1]) === process.pid;
  } catch { return false; }
});

const reportOf = (directory: string) => JSON.parse(readFileSync(join(directory, 'learning-report.json'), 'utf8')) as Record<string, unknown>;

describe('題後學習搭真實受管 Pi Worker', () => {
  it('兩次有界請求完成 episode 與 lesson；不帶任何工具，用量與思考層級如實記錄', async () => {
    let source = '';
    const workers: number[] = [];
    const reply = learningReply(() => source);
    const provider = await startProvider(body => { workers.push(workerPids().length); return reply(body); });
    const f = fixture(provider.baseUrl);
    source = f.source;

    const report = await f.run();

    // 請求在途時看得到受管 Worker，結尾的「沒有殘留」才有意義。
    expect(workers).toEqual([1, 1]);
    expect(report).toMatchObject({
      status: 'completed', requests: 2, thinkingLevel: 'high',
      usage: { availability: 'reported', input: 20, output: 4, reasoning: 2, lowerBound: false },
    });
    expect(reportOf(f.directory)).toEqual(JSON.parse(JSON.stringify(report)));
    const saved = f.store.getEpisode(f.episode.episode_id)!;
    expect(saved).toMatchObject({ episode_status: 'completed', lesson_status: 'completed', model: 'mock/m', content: { summary: 'listing was denied' } });
    expect(saved.lesson_ids).toHaveLength(1);
    expect(saved.requests.map(request => [request.phase, request.state, request.finish])).toEqual([['episode', 'received', 'stop'], ['lesson', 'received', 'stop']]);

    expect(provider.seen).toHaveLength(2);
    for (const { authorization, body } of provider.seen) {
      expect(authorization).toBe(`Bearer ${KEY}`);
      expect(body.tools ?? []).toEqual([]);
      expect(body.tool_choice).toBeUndefined();
      expect(body.thinking).toEqual({ type: 'enabled' });
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.max_tokens).toBe(8000);
      // 每次請求是獨立 session：系統指示加一則 user 訊息，不帶前一次的對話。
      expect(body.messages.filter(message => message.role === 'user')).toHaveLength(1);
      expect(body.messages.filter(message => message.role === 'assistant' || message.role === 'tool')).toEqual([]);
      expect(JSON.stringify(body.messages.filter(message => message.role === 'system' || message.role === 'developer'))).toContain('Organize sanitized CTF experience');
    }
    expect(JSON.stringify(provider.seen.map(entry => entry.body))).toContain('CTF_MEMORY_EPISODE');
    expect(JSON.stringify([report, reportOf(f.directory), saved])).not.toContain(KEY);
    expect(workerPids()).toEqual([]);
  }, 120_000);

  it('`#off` 明確關閉思考', async () => {
    let source = '';
    const provider = await startProvider(learningReply(() => source));
    const f = fixture(provider.baseUrl, 'mock/m#off');
    source = f.source;

    const report = await f.run();

    expect(report).toMatchObject({ status: 'completed', requests: 2, thinkingLevel: 'off' });
    expect(provider.seen.map(entry => entry.body.thinking)).toEqual([{ type: 'disabled' }, { type: 'disabled' }]);
    expect(f.store.getEpisode(f.episode.episode_id)).toMatchObject({ model: 'mock/m#off', lesson_status: 'completed' });
  }, 120_000);

  it('模型停用 `high` 且沒寫 `#level`：不啟動 Worker、不送 HTTP，原因寫入報告與 episode', async () => {
    const provider = await startProvider(() => 'unused');
    const f = fixture(provider.baseUrl, 'mock/m', { high: null });

    const report = await f.run();

    expect(report).toMatchObject({ status: 'failed', requests: 0 });
    expect(String(report.error)).toContain('write an explicit #level');
    expect(f.store.getEpisode(f.episode.episode_id)).toMatchObject({ episode_status: 'pending', requests: [], error: report.error });
    expect(provider.seen).toEqual([]);
    expect(rig.admissions).toEqual([]);
    expect(workerPids()).toEqual([]);
  }, 120_000);

  it('供應商回虛構工具呼叫時只送一次 HTTP：第二次准入被拒，episode 記為失敗', async () => {
    rig.pollDelayMs = 1_000;
    const provider = await startProvider(() => ({ tool: 'bash' }));
    const f = fixture(provider.baseUrl);

    const report = await f.run();

    expect(provider.seen).toHaveLength(1);
    expect(rig.admissions).toEqual(['admitted', 'denied: learning budget']);
    expect(report).toMatchObject({ status: 'partial', requests: 1 });
    const saved = f.store.getEpisode(f.episode.episode_id)!;
    expect(saved).toMatchObject({ episode_status: 'failed', content: null, lesson_status: 'pending' });
    expect(saved.requests).toHaveLength(1);
    expect(workerPids()).toEqual([]);
  }, 120_000);

  it('供應商不回應時在學習期限收束：回執記 unknown、保留額度、寫出報告且不留 Worker', async () => {
    const provider = await startProvider(() => undefined);
    const f = fixture(provider.baseUrl);

    const report = await f.run(20_000);

    expect(provider.seen).toHaveLength(1);
    expect(report).toMatchObject({ status: 'partial', requests: 1, usage: { availability: 'unavailable', lowerBound: true } });
    expect(report.reservedTokens).toBeGreaterThan(8000);
    expect(reportOf(f.directory)).toMatchObject({ status: 'partial', requests: 1 });
    const saved = f.store.getEpisode(f.episode.episode_id)!;
    expect(saved).toMatchObject({ episode_status: 'unknown', content: null });
    expect(saved.requests).toMatchObject([{ phase: 'episode', state: 'unknown', usage: { availability: 'unavailable' } }]);
    await vi.waitFor(() => expect(provider.abandoned()).toBe(1));
    expect(workerPids()).toEqual([]);
  }, 120_000);
});
