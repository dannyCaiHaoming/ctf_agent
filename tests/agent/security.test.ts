import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { launch } from '../../apps/launcher/src/launch.js';
import { Experience, Notes } from '../../apps/launcher/src/memory.js';
import { createRedactor, loadTrace, Trace } from '../../apps/launcher/src/trace.js';
import { offlineTask, solvingModel, unfinishedModel } from '../../fixtures/offline-task.js';
import { allFiles, call, offlineRun } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup(), KEY = 'offline-model-key-0123456789';

it('金鑰真的送給供應商，但不出現在任何保存的檔案；被遮蔽的內容有標示', async () => {
  // 讀一個檔名帶金鑰的工作檔，讓回查索引落盤且全目錄掃描涵蓋它。
  const named = `work/${KEY}.txt`;
  const { received, dir, view } = await offlineRun(temp, (_request, i) => i === 1
    ? { text: `Authorization: Bearer ${KEY}`, toolCalls: [
      { name: 'ctf_note_write', arguments: { kind: 'fact', text: `金鑰是 ${KEY}` } },
      { name: 'ctf_workspace_write', arguments: { path: named, content: 'x' } },
      { name: 'ctf_workspace_read', arguments: { path: named } }
    ] } : { text: `停止 ${KEY}` });
  expect(received[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(allFiles(dir).some(file => file.endsWith('/.ctf-context.json'))).toBe(true);
  for (const file of allFiles(dir)) expect(readFileSync(file, 'utf8').includes(KEY), file).toBe(false);
  expect(JSON.stringify(view.response(1))).toContain('[redacted:');
  expect(view.omitted()).toEqual(expect.arrayContaining([expect.objectContaining({ what: '保存時遮蔽秘密', type: 'model.request' }), expect.objectContaining({ what: '保存時遮蔽秘密', type: 'model.response' })]));
  for (const name of ['trace.jsonl', 'blobs.jsonl', 'state/run.json']) expect(statSync(join(dir, name)).mode & 0o077, name).toBe(0);
});

it('每個角色只拿得到自己的工具；預設關閉的能力不會出現在工具參數裡', async () => {
  const { received } = await offlineRun(temp, solvingModel);
  const tools = (role: string) => received.find(r => JSON.stringify(r.body.messages[0]).includes(`角色：${role}`))!.body.tools!.map(t => t.function.name).sort();
  const solver = tools('solver'), verifier = tools('verifier');
  expect(verifier).toEqual(['ctf_artifact_read', 'ctf_job_cancel', 'ctf_job_read', 'ctf_job_run', 'ctf_package_read', 'ctf_verification_report',
    'ctf_workspace_diff', 'ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_write']);
  expect(solver).not.toContain('ctf_verification_report');
  // 沒有授權目標、沒有 callback 設定，就沒有對應工具；Pi 內建的 bash／edit 等也不會出現。
  expect(solver.every(name => /^(ctf_|skill$)/.test(name))).toBe(true);
  expect(solver.filter(name => /http|callback/.test(name))).toEqual([]);
  expect(JSON.stringify(received[0]!.body.tools)).not.toContain('wait_ms');
});

it('不合法的呼叫不執行：越界路徑、錯誤型別、未知欄位與不存在的工具', async () => {
  const bad = [['ctf_workspace_read', { path: '../../state/run.json' }], ['ctf_workspace_write', { path: 'materials/x', content: 'x' }], ['ctf_job_run', { argv: ['true'], timeout_ms: '5' }],
    ['ctf_job_run', { argv: ['true'], env: {} }], ['bash', { command: 'true' }], ['ctf_verification_report', {}]] as const;
  const { view, state } = await offlineRun(temp, (_request, i) => i === 1 ? { toolCalls: bad.map(([name, args]) => ({ name, arguments: args })) } : { text: '停止' });
  bad.forEach((_, i) => expect(view.tool(`call_1_${i + 1}`), bad[i]![0]).toMatchObject({ isError: true }));
  for (const i of [3, 4, 5, 6]) expect(view.tool(`call_1_${i}`).executed).toBe(false);
  expect(state.usage.jobs).toBe(0);
});

it('job 的環境沒有供應商金鑰', async () => {
  const { view } = await offlineRun(temp, (_request, i) => i === 1 ? call('ctf_job_run', { argv: ['env'] }) : { text: '停止' });
  const output = JSON.stringify(view.tool('call_1_1').raw);
  expect(output).toContain('CTF_WORK=');
  expect(output).not.toMatch(/OFFLINE_MODEL_KEY|redacted/);
});

it('沒有隔離的 job 執行環境、或部署範圍不明時拒絕啟動', async () => {
  const task = await offlineTask(temp.tempDir('gate-'), 'http://127.0.0.1:9/v1');
  await expect(launch({ ...task, runId: 'a' })).rejects.toThrow(/job isolation requires a tool image/);
  const shared = await offlineTask(temp.tempDir('gate-'), 'http://127.0.0.1:9/v1', { profile: { deployment: { mode: 'remote-competition' } } });
  await expect(launch({ ...shared, allowHostJobs: true, runId: 'b' })).rejects.toThrow(/remote-competition requires an isolated tool-image/);
  await expect(launch({ ...task, allowHostJobs: true, runsRoot: join(import.meta.dirname, 'runs') })).rejects.toThrow(/must be outside the repository/);
});

it('紀錄寫不進去就停止，不讓沒有紀錄的執行繼續', () => {
  const trace = new Trace(temp.tempDir('trace-'), []);
  let failed = 0;
  trace.onFailure = () => { failed++; };
  trace.event('a', {});
  trace.close();
  expect(() => trace.event('b', {})).toThrow('trace_write_failed');
  expect(() => trace.event('c', {})).toThrow('trace_write_failed');
  expect(failed).toBe(1);
});

it('紀錄被截在半行時仍可讀，並標示不完整；遺失的內容不當成空值', () => {
  const dir = temp.tempDir('trace-');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'trace.jsonl'), `{"seq":1,"at":"t","type":"a","x":{"$blob":"${'0'.repeat(64)}"}}\n{"seq":2,"at`);
  writeFileSync(join(dir, 'blobs.jsonl'), '');
  const loaded = loadTrace(dir);
  expect(loaded).toMatchObject({ truncated: true, events: [{ seq: 1 }] });
  expect(loaded.resolve(loaded.events[0]!.x)).toMatch(/^\[missing blob/);
});

it('去敏：已知秘密、憑證欄位、標頭與跳脫過的 JSON 字串', () => {
  const redactor = createRedactor(['s3cr3t"value']);
  for (const input of ['x s3cr3t"value y', JSON.stringify({ a: 's3cr3t"value' })]) expect(redactor.text(input)).not.toContain('s3cr3t');
  expect(redactor.value({ headers: { Cookie: 'sid=abc', accept: 'a' }, list: [{ password: 'p' }] })).toEqual({ value: { headers: { Cookie: '[redacted:cookie]', accept: 'a' }, list: [{ password: '[redacted:password]' }] }, count: 2 });
  expect(redactor.text(JSON.stringify(JSON.stringify({ api_key: 'abc' })))).not.toContain('abc');
  expect(redactor.text('GET / HTTP/1.1\r\nCookie: sid=abc\r\n')).toBe('GET / HTTP/1.1\r\nCookie: [redacted:cookie]\r\n');
});

it('跨 run 經驗：預設不保存；開啟後不含候選與答案，且不回傳給同一題', async () => {
  const off = await offlineRun(temp, unfinishedModel);
  expect(allFiles(off.dir).some(f => f.endsWith('experience.jsonl'))).toBe(false);
  const store = new Experience(join(temp.tempDir('exp-'), 'experience.jsonl'), createRedactor([])), notes = new Notes();
  notes.write({ kind: 'fact', text: 'awk 可加總 token=abcdef 得到 demo{not-a-real-answer}' });
  notes.write({ kind: 'candidate', text: 'sum=100' });
  await store.save({ run: 'r', challenge: 'a', title: null, solved: true, notes: notes.read() });
  expect((await store.search('awk 加總', 'a')).hits).toEqual([]);
  const [hit] = (await store.search('awk 加總', 'b')).hits;
  expect(hit!.snippet).toContain('awk');
  expect(readFileSync(store.path, 'utf8')).not.toMatch(/not-a-real-answer|abcdef|sum=100/);
});
