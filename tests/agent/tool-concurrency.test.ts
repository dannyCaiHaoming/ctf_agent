import { expect, it } from 'vitest';
import { CookieJar } from '../../apps/launcher/src/http-tools.js';
import { Notes } from '../../apps/launcher/src/memory.js';
import { solverTools, type Services, type SessionBinding } from '../../apps/launcher/src/tools.js';
import type { ScriptedReply } from '../../fixtures/scripted-model.js';
import { offlineRun } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

// 真實 launch() 與 Pi 工具排程；只有模型是假的。
const temp = useTempCleanup();
/** 依序回覆每一批工具呼叫，用完後停止。 */
const batches = (...list: ScriptedReply['toolCalls'][]) => {
  let turn = 0;
  return (): ScriptedReply => turn < list.length ? { toolCalls: list[turn++]! } : { text: '停止' };
};
const write = (path: string, content: string) => ({ name: 'ctf_workspace_write', arguments: { path, content } });
const read = (path: string) => ({ name: 'ctf_workspace_read', arguments: { path } });

it('同批 write→read 依序執行，read 讀到新內容', async () => {
  const { view } = await offlineRun(temp, batches([write('work/x.txt', 'old')], [write('work/x.txt', 'new'), read('work/x.txt')]));
  expect(view.tool('call_2_2').raw).toMatchObject({ text: 'new' });
  const seq = (type: string, id: string) => view.events.find(event => event.type === type && event.toolCallId === id)!.seq;
  expect(seq('tool.start', 'call_2_2')).toBeGreaterThan(seq('tool.end', 'call_2_1'));
});

it('同批唯讀查詢與寫筆記並行：全部 tool.start 早於第一個 tool.end', async () => {
  const calls = [
    read('materials/numbers.txt'),
    { name: 'ctf_workspace_search', arguments: { path: 'materials', needle: '7' } },
    { name: 'ctf_workspace_list', arguments: { path: 'materials' } },
    { name: 'skill', arguments: { name: 'recon-investigation' } },
    { name: 'ctf_note_write', arguments: { kind: 'fact', text: 'parallel note' } },
    { name: 'ctf_note_read', arguments: {} }
  ];
  const { view } = await offlineRun(temp, batches(calls));
  const events = view.events.filter(event => (event.type === 'tool.start' || event.type === 'tool.end') && event.request === 1);
  expect(events.slice(0, calls.length).map(event => event.type)).toEqual(calls.map(() => 'tool.start'));
  expect(events.filter(event => event.type === 'tool.end').map(event => event.isError)).toEqual(calls.map(() => false));
});

it('同批 job→write：job 指紋用寫前內容，不把改寫後的下一次執行誤判為重複', async () => {
  const job = { name: 'ctf_job_run', arguments: { argv: ['sh', 's.sh'] } };
  const { view } = await offlineRun(temp, batches(
    [write('work/s.sh', 'echo same\n')], [job, write('work/s.sh', 'echo same # v2\n')], [job], [job]
  ));
  // 第 3 批執行的是改寫後腳本；只有第 4 批與它重複。若同批寫檔先套用，第 3 批就會被誤判。
  const duplicates = view.events.filter(event => event.type === 'exploration.duplicate');
  expect(duplicates).toEqual([expect.objectContaining({ occurrence: 2, ref: (view.tool('call_4_1').raw as { job: string }).job })]);
});

it('副作用工具有明確的 sequential 標記，唯讀與 ctf_note_write 維持 parallel', () => {
  const dir = temp.tempDir('tool-flags-');
  const services = {
    run: 'run', runDir: dir, skillRoot: dir, trace: { event() {} }, secrets: [], hasToolImage: false,
    deployment: { mode: 'local-docker' },
    budget: { limits: { allowAsyncJobs: false, allowHttpBatch: true, allowHttpBodyPacing: false, allowCallbackRespond: false, allowCallbackHttpStatic: false } },
    candidates: { publications: { snapshot: () => [], bytes: async () => ({ bytes: Buffer.alloc(0) }) }, packages: {} },
    jobs: {}, callbacks: {}, experience: {}
  } as unknown as Services;
  const binding = {
    session: 's', role: 'solver', execution: 'e',
    roots: { materialsDir: dir, workDir: dir, publishedDir: dir, callbacksDir: dir },
    state: {
      challenge: { id: 'offline-sum', title: null, target: { protocol: 'http', url: 'http://127.0.0.1:1/', host: '127.0.0.1', port: 1 }, reachability: null, materials: [], materialsDir: dir },
      notes: new Notes(), jar: new CookieJar(), httpBodies: new Map(), loadedSkills: new Set()
    }
  } as unknown as SessionBinding;
  const tools = solverTools(services, binding, { active() {}, verify: async () => ({}) });
  const sequential = tools.filter(tool => tool.sequential).map(tool => tool.name).sort();
  expect(sequential).toEqual([
    'ctf_artifact_publish', 'ctf_callback_close', 'ctf_callback_create', 'ctf_completion_request',
    'ctf_http_batch', 'ctf_http_request', 'ctf_job_cancel', 'ctf_job_run',
    'ctf_package_publish', 'ctf_verify_candidate', 'ctf_workspace_write'
  ]);
  expect(tools.find(tool => tool.name === 'ctf_note_write')?.sequential).toBeUndefined();
});
