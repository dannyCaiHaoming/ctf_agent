import { expect, it, vi } from 'vitest';
import { launch } from '../../apps/launcher/src/launch.js';
import { offlineTask } from '../../fixtures/offline-task.js';
import { calledTools, lastResult, startScriptedModel, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
import { call } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup();

/**
 * turn_end 合併訊息的 customType 不進 trace 也不進請求主體（Pi 轉成請求時會丟掉），只能從 Pi 會話訊息讀。
 * 這裡只多讀一次會話訊息，不改任何行為。
 */
const customMessages = vi.hoisted(() => [] as { customType: string; text: string }[]);
vi.mock('@earendil-works/pi-coding-agent', async importOriginal => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-coding-agent')>();
  return {
    ...actual,
    createAgentSession: async (options: Parameters<typeof actual.createAgentSession>[0]) => {
      const created = await actual.createAgentSession(options);
      const prompt = created.session.prompt.bind(created.session);
      let seen = 0;
      created.session.prompt = async (text, promptOptions) => {
        await prompt(text, promptOptions);
        const custom = created.session.messages.filter(message => message.role === 'custom');
        for (const message of custom.slice(seen)) {
          const content = typeof message.content === 'string' ? message.content : message.content.map(part => part.type === 'text' ? part.text : '').join('');
          customMessages.push({ customType: message.customType, text: content });
        }
        seen = custom.length;
      };
      return created;
    }
  };
});

const REMINDER = '宿主偵測到 callback 通道已收到入站事件但尚未輪詢讀取';
const CALLBACK_PROFILE = { deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener' } } };

async function runWithCallbacks(reply: (request: ChatRequest, index: number) => ScriptedReply, extra: Parameters<typeof offlineTask>[2] = {}) {
  customMessages.length = 0;
  const model = await startScriptedModel(reply);
  temp.register(() => model.close());
  const directory = temp.tempDir('callback-reminder-');
  const task = await offlineTask(directory, model.url, { budget: { maxContinuations: 0 }, profile: CALLBACK_PROFILE, ...extra });
  const result = await launch({ ...task, allowHostJobs: true, runId: 'run' });
  return { result, received: model.requests, view: RunView.open(result.runDir!) };
}

const created = (request: ChatRequest) => JSON.parse(lastResult(request, 'ctf_callback_create')) as { channel: string; url: string };
/** 入站請求在回覆送出前就寫進本機通道；延遲回覆讓 listener 先記錄事件，之後的 turn_end 才看得到。 */
const inboundThen = (request: ChatRequest, reply: ScriptedReply): ScriptedReply => {
  void fetch(created(request).url, { method: 'POST', body: 'synthetic-inbound' }).catch(() => undefined);
  return { ...reply, delayMs: 300 };
};
const reminders = (view: RunView) => view.events.filter(event => event.type === 'message.sent' && String(event.text).includes(REMINDER));
const toolEnd = (view: RunView, tool: string) => view.events.find(event => event.type === 'tool.end' && event.tool === tool)!;

it('通道已收到事件但未輪詢：turn_end 送一次 host-reminder，之後的回合不再重送', async () => {
  const { received, view, result } = await runWithCallbacks(request => {
    const done = calledTools(request);
    if (!done.includes('ctf_callback_create')) return call('ctf_callback_create', { protocol: 'http' });
    if (!done.includes('ctf_workspace_list')) return inboundThen(request, call('ctf_workspace_list', { path: 'materials' }));
    if (!done.includes('ctf_note_write')) return call('ctf_note_write', { kind: 'fact', text: '通道已建立' });
    return { text: '停止' };
  });
  expect(result.status).toBe('completed');
  const [reminder, ...rest] = reminders(view);
  expect(rest).toEqual([]);
  const channel = (toolEnd(view, 'ctf_callback_create').raw as { channel: string }).channel;
  expect(reminder).toMatchObject({ kind: 'reminder', callbackChannels: [channel] });
  expect(String(reminder!.text)).toContain(`${channel}（http，1 筆）`);
  expect(String(reminder!.text)).toContain('ctf_callback_poll');
  expect(String(reminder!.text)).toContain('不可信');
  // 提醒只含宿主計算的欄位，外部請求內容不進提醒。
  expect(String(reminder!.text)).not.toContain('synthetic-inbound');
  expect(view.events.find(event => event.type === 'message.delivered' && event.message === reminder!.message)).toMatchObject({ request: 3 });
  expect(JSON.stringify(received[2]!.body.messages)).toContain(REMINDER);
  // 單獨送出的未輪詢提醒是 host-reminder，不是預算訊息。
  expect(customMessages.filter(entry => entry.text.includes(REMINDER))).toEqual([{ customType: 'host-reminder', text: String(reminder!.text) }]);
});

it('已輪詢讀到事件：0 次提醒，之後的回合也不補送', async () => {
  const { view, result } = await runWithCallbacks(request => {
    const done = calledTools(request);
    if (!done.includes('ctf_callback_create')) return call('ctf_callback_create', { protocol: 'http' });
    if (!done.includes('ctf_callback_poll')) {
      const { channel } = created(request);
      void fetch(created(request).url, { method: 'POST', body: 'synthetic-inbound' }).catch(() => undefined);
      return { delayMs: 300, toolCalls: [{ name: 'ctf_callback_poll', arguments: { channel, wait_ms: 3000 } }] };
    }
    if (!done.includes('ctf_note_write')) return call('ctf_note_write', { kind: 'fact', text: '已讀取事件' });
    return { text: '停止' };
  });
  expect(result.status).toBe('completed');
  expect(toolEnd(view, 'ctf_callback_poll')).toMatchObject({ isError: false });
  expect(toolEnd(view, 'ctf_callback_poll').raw).toMatchObject({ totalEvents: 1, events: [{ bodyBytes: 17 }] });
  expect(reminders(view)).toEqual([]);
  expect(customMessages.some(entry => entry.text.includes(REMINDER))).toBe(false);
});

it('headroom 不足時不送也不消耗，之後有餘量的回合送達一次', async () => {
  const { received, view, result } = await runWithCallbacks(request => {
    if (!request.tools?.length) return { text: '摘要：保留通道與工具結果。' };
    const done = calledTools(request);
    if (!done.includes('ctf_callback_create')) return call('ctf_callback_create', { protocol: 'http' });
    if (!done.includes('ctf_workspace_list')) {
      return inboundThen(request, { ...call('ctf_workspace_list', { path: 'materials' }), usage: { prompt_tokens: 11_990, completion_tokens: 20 } });
    }
    if (!done.includes('ctf_note_write')) return call('ctf_note_write', { kind: 'fact', text: 'n' });
    return { text: '停止' };
  }, { model: { contextWindow: 16_000, maxTokens: 1000 } });
  expect(result.status).toBe('completed');
  const [reminder, ...rest] = reminders(view);
  expect(rest).toEqual([]);
  // 餘量不足的那一回合（清單工具結果之後）不能送出也不能消耗一次額度：提醒只能在之後的回合送達。
  expect(reminder!.seq).toBeGreaterThan(toolEnd(view, 'ctf_workspace_list').seq);
  expect(reminder!.seq).toBeGreaterThan(toolEnd(view, 'ctf_note_write').seq);
  const delivered = view.events.find(event => event.type === 'message.delivered' && event.message === reminder!.message);
  expect(Number(delivered!.request)).toBeGreaterThan(3);
  expect(JSON.stringify(received[Number(delivered!.request) - 1]!.body.messages)).toContain(REMINDER);
});

it('多個未輪詢通道：全部列在提醒與 meta.callbackChannels，順序不保證', async () => {
  const { view, result } = await runWithCallbacks(request => {
    const done = calledTools(request);
    if (!done.includes('ctf_callback_create')) {
      return { toolCalls: Array.from({ length: 4 }, () => ({ name: 'ctf_callback_create', arguments: { protocol: 'http' } })) };
    }
    if (!done.includes('ctf_workspace_list')) {
      // 四個通道各自的結果依 tool_call_id 對回去，再逐一送入站請求。
      const urls = request.messages.flatMap(message => message.tool_calls ?? []).filter(call => call.function.name === 'ctf_callback_create')
        .map(call => JSON.parse(String(request.messages.find(message => message.role === 'tool' && message.tool_call_id === call.id)?.content)) as { url: string });
      for (const { url } of urls) void fetch(url, { method: 'POST', body: 'synthetic-inbound' }).catch(() => undefined);
      return { delayMs: 300, toolCalls: [{ name: 'ctf_workspace_list', arguments: { path: 'materials' } }] };
    }
    return { text: '停止' };
  });
  expect(result.status).toBe('completed');
  const [reminder, ...rest] = reminders(view);
  expect(rest).toEqual([]);
  const channels = view.events.filter(event => event.type === 'tool.end' && event.tool === 'ctf_callback_create').map(event => (event.raw as { channel: string }).channel);
  expect(channels).toHaveLength(4);
  expect([...(reminder!.callbackChannels as string[])].sort()).toEqual([...channels].sort());
  for (const channel of channels) expect(String(reminder!.text)).toContain(`${channel}（http，1 筆）`);
  expect(String(reminder!.text)).not.toContain('等共');
});
