import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { launch } from '../../apps/launcher/src/launch.js';
import { Experience, Notes } from '../../apps/launcher/src/memory.js';
import { createRedactor, loadTrace, Trace } from '../../apps/launcher/src/trace.js';
import { offlineTask, solvingModel, unfinishedModel } from '../../fixtures/offline-task.js';
import { calledTools, systemText, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { allFiles, call, offlineRun } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup(), KEY = 'offline-model-key-0123456789';

it('金鑰真的送給供應商，但不出現在任何保存的檔案；被遮蔽的內容有標示', async () => {
  const { received, dir, view } = await offlineRun(temp, (_request, i) => i === 1
    ? call('ctf_note_write', { kind: 'fact', text: `金鑰是 ${KEY}` }, `Authorization: Bearer ${KEY}`) : { text: `停止 ${KEY}` });
  expect(received[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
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

const isBranch = (request: ChatRequest) => systemText(request).includes('角色：branch');
const branchRun = (name: string, extra: Record<string, unknown> = {}) => call('ctf_solver_branch_run', { branches: [{ name, hypothesis: '假設', focus: '焦點', ...extra }] });
const branchReport = () => call('ctf_branch_report', { status: 'inconclusive', summary: '完成', findings: [] });

/** 授權目標替身：記下每個請求的方法、路徑與 cookie；`/login` 設定 cookie。 */
async function cookieTarget() {
  const seen: { method: string; path: string; cookie: string }[] = [];
  const server = createServer((request, response) => {
    seen.push({ method: request.method!, path: request.url!, cookie: request.headers.cookie ?? '' });
    response.writeHead(200, request.url === '/login' ? { 'set-cookie': 'sid=branch-a; Path=/' } : {});
    response.end('ok');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  temp.register(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const challenges = join(temp.tempDir('target-'), 'challenges.json');
  writeFileSync(challenges, JSON.stringify({ challenges: [{ id: 'offline-sum', statement: '授權目標', materials: [], target: { protocol: 'http', url: `${url}/` } }] }));
  return { url, seen, challenges };
}

it('預設不啟用分支：lead 沒有 ctf_solver_branch_run', async () => {
  const { received } = await offlineRun(temp, () => ({ text: '停止' }));
  for (const tool of ['ctf_solver_branch_run', 'ctf_solver_branch_cancel']) expect(received[0]!.body.tools!.map(t => t.function.name)).not.toContain(tool);
});

it('唯讀分支只有自己的工具；lead 專屬呼叫不執行；HTTP 只有 GET／HEAD／OPTIONS 且沒有請求主體', async () => {
  const target = await cookieTarget();
  const forbidden = ['ctf_package_publish', 'ctf_package_read', 'ctf_verify_candidate', 'ctf_completion_request', 'ctf_solver_branch_run', 'ctf_solver_branch_cancel', 'ctf_note_write', 'ctf_exploration_plan', 'ctf_callback_create', 'ctf_experience_search'];
  const attempts = [...forbidden.map(name => ({ name, arguments: {} })), { name: 'ctf_http_request', arguments: { url: `${target.url}/x`, method: 'POST' } }, { name: 'ctf_http_request', arguments: { url: `${target.url}/x`, body: 'b' } }];
  const { received, view } = await offlineRun(temp, request => {
    if (!isBranch(request)) return calledTools(request).length ? { text: '停止' } : branchRun('ro');
    return calledTools(request).length ? branchReport() : { toolCalls: attempts };
  }, { budget: { solverMaxBranches: 2, solverBranchAutoStart: false, allowHttpBatch: true, allowHttpBodyPacing: true, maxContinuations: 0 }, profile: { challenges: target.challenges, deployment: { mode: 'local-docker' } } });
  expect(received.find(r => !isBranch(r.body))!.body.tools!.map(t => t.function.name)).toEqual(expect.arrayContaining(['ctf_solver_branch_run', 'ctf_solver_branch_cancel']));
  const branch = received.find(r => isBranch(r.body))!.body.tools! as { function: { name: string; parameters: { properties: Record<string, any> } } }[];
  expect(branch.map(t => t.function.name).sort()).toEqual(['ctf_artifact_publish', 'ctf_artifact_read', 'ctf_branch_report', 'ctf_http_batch', 'ctf_http_request', 'ctf_job_cancel', 'ctf_job_read', 'ctf_job_run',
    'ctf_workspace_diff', 'ctf_workspace_list', 'ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_view', 'ctf_workspace_write', 'skill']);
  const schema = (name: string) => branch.find(t => t.function.name === name)!.function.parameters.properties;
  for (const item of [schema('ctf_http_request'), schema('ctf_http_batch').requests.items.properties]) {
    expect(item.method.enum).toEqual(['GET', 'HEAD', 'OPTIONS']);
    for (const field of ['body', 'body_base64', 'body_path', 'body_pacing']) expect(item).not.toHaveProperty(field);
  }
  expect(schema('ctf_job_run')).not.toHaveProperty('wait_ms');
  const session = 'offline-sum-branch-1-1';
  const ends = view.events.filter(e => e.type === 'tool.end' && e.session === session && e.tool !== 'ctf_branch_report');
  expect(ends.map(e => e.tool)).toEqual(attempts.map(a => a.name));
  expect(ends.filter(e => e.executed !== false || e.isError !== true)).toEqual([]);
  expect(target.seen).toEqual([]);
});

it('shared 模式下 lead 明確要求 shared 的分支放行 POST；各分支與 lead 仍是獨立 cookie 與私有 work/', async () => {
  const target = await cookieTarget();
  const request = (path: string, extra: Record<string, unknown> = {}) => ({ name: 'ctf_http_request', arguments: { url: `${target.url}${path}`, ...extra } });
  const { view } = await offlineRun(temp, (received): ScriptedReply => {
    const step = calledTools(received).length;
    if (!isBranch(received)) {
      // 分支在背景跑：名額只有 1，等 a 回報後才派得出 b；兩者都回報後 lead 才自己發請求。
      // 派發結果本身也帶會話 id，只認分支回報訊息。
      const reported = (session: string) => received.messages.some(m => { const text = JSON.stringify(m.content); return m.role === 'user' && text.includes('## 分支回報') && text.includes(session); });
      if (!step) return branchRun('a', { http_mode: 'shared' });
      if (!reported('offline-sum-branch-1-1')) return { text: '等分支回報' };
      if (step === 1) return branchRun('b', { http_mode: 'shared' });
      if (!reported('offline-sum-branch-2-1')) return { text: '等分支回報' };
      return step === 2 ? { toolCalls: [request('/lead')] } : { text: '停止' };
    }
    const task = JSON.stringify(received.messages.find(m => m.role === 'user')?.content);
    if (task.includes('分支 a）')) {
      if (!step) return { toolCalls: [{ name: 'ctf_workspace_write', arguments: { path: 'work/secret.txt', content: 'a-only' } }, request('/login', { method: 'POST', body: 'u=1' })] };
      return step === 2 ? { toolCalls: [request('/a-again')] } : branchReport();
    }
    if (!step) return { toolCalls: [{ name: 'ctf_workspace_read', arguments: { path: 'work/secret.txt' } }, { name: 'ctf_workspace_read', arguments: { path: 'work/../offline-sum-branch-1-1/secret.txt' } }, request('/b', { method: 'PUT', body: 'x' })] };
    return branchReport();
  }, { budget: { solverMaxBranches: 1, solverBranchAutoStart: false, solverBranchHttpMode: 'shared', maxSteps: 60, maxContinuations: 0 }, profile: { challenges: target.challenges } });
  expect(target.seen).toEqual([
    { method: 'POST', path: '/login', cookie: '' }, { method: 'GET', path: '/a-again', cookie: 'sid=branch-a' },
    { method: 'PUT', path: '/b', cookie: '' }, { method: 'GET', path: '/lead', cookie: '' }
  ]);
  const reads = view.events.filter(e => e.type === 'tool.end' && e.session === 'offline-sum-branch-2-1' && e.tool === 'ctf_workspace_read');
  expect(reads.map(e => e.isError)).toEqual([true, true]);
  expect(JSON.stringify(reads)).not.toContain('a-only');
});

it('shared profile 的開場偵察分支仍唯讀；同一批只有明確要求 shared 的分支能寫入', async () => {
  const target = await cookieTarget();
  const post = (path: string) => ({ name: 'ctf_http_request', arguments: { url: `${target.url}${path}`, method: 'POST', body: 'x' } });
  const { view } = await offlineRun(temp, request => {
    if (!isBranch(request)) return calledTools(request).length ? { text: '停止' } : call('ctf_solver_branch_run', { branches: [
      { name: 'writer', hypothesis: 'h', focus: 'f', http_mode: 'shared' }, { name: 'reader', hypothesis: 'h', focus: 'f' }
    ] });
    if (calledTools(request).length) return branchReport();
    const task = JSON.stringify(request.messages.find(m => m.role === 'user')?.content);
    return { toolCalls: [post(task.includes('分支 writer）') ? '/writer' : task.includes('分支 reader）') ? '/reader' : '/auto')] };
  }, { budget: { solverMaxBranches: 5, solverBranchHttpMode: 'shared', maxContinuations: 0 }, profile: { challenges: target.challenges } });
  const dispatched = view.events.filter(e => e.type === 'handoff.dispatch');
  const auto = dispatched.filter(e => e.wave === 1);
  expect(auto.length).toBeGreaterThan(0);
  expect(auto.map(e => e.httpMode)).toEqual(auto.map(() => 'readonly'));
  expect(Object.fromEntries(dispatched.filter(e => e.wave === 2).map(e => [String(e.name), e.httpMode]))).toEqual({ writer: 'shared', reader: 'readonly' });
  expect(target.seen.map(r => `${r.method} ${r.path}`)).toEqual(['POST /writer']);
  expect(view.events.find(e => e.type === 'branch.batch' && e.trigger === 'lead')).toMatchObject({ httpMode: 'mixed' });
});

it('readonly profile 不接受 http_mode：整個呼叫不執行、不派任何分支', async () => {
  for (const mode of ['shared', 'readonly']) {
    const { view } = await offlineRun(temp, request => calledTools(request).length ? { text: '停止' } : branchRun('x', { http_mode: mode }),
      { budget: { solverMaxBranches: 1, solverBranchAutoStart: false, maxContinuations: 0 } });
    const [run] = view.events.filter(e => e.type === 'tool.end' && e.tool === 'ctf_solver_branch_run');
    expect(run, mode).toMatchObject({ executed: false, isError: true });
    expect(String(run!.result), mode).toContain('denied: argument');
    expect(view.events.filter(e => e.type === 'handoff.dispatch'), mode).toEqual([]);
  }
});

it('不合法的呼叫不執行：越界路徑、錯誤型別、未知欄位與不存在的工具', async () => {
  const bad = [['ctf_workspace_read', { path: '../../state/run.json' }], ['ctf_workspace_write', { path: 'materials/x', content: 'x' }], ['ctf_job_run', { probes: [{ name: 'p', argv: ['true'] }], timeout_ms: '5' }],
    ['ctf_job_run', { probes: [{ name: 'p', argv: ['true'] }], env: {} }], ['bash', { command: 'true' }], ['ctf_verification_report', {}]] as const;
  const { view, state } = await offlineRun(temp, (_request, i) => i === 1 ? { toolCalls: bad.map(([name, args]) => ({ name, arguments: args })) } : { text: '停止' });
  bad.forEach((_, i) => expect(view.tool(`call_1_${i + 1}`), bad[i]![0]).toMatchObject({ isError: true }));
  for (const i of [3, 4, 5, 6]) expect(view.tool(`call_1_${i}`).executed).toBe(false);
  expect(state.usage.jobs).toBe(0);
});

it('job 的環境沒有供應商金鑰', async () => {
  const { view } = await offlineRun(temp, (_request, i) => i === 1 ? call('ctf_job_run', { probes: [{ name: 'p', argv: ['env'] }] }) : { text: '停止' });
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
