/** 無害的離線示範任務：加總一個文字檔裡的整數。提供假模型腳本、裁判與一次可執行的 run 設定。 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CompletionJudge } from '../apps/launcher/src/completion-tools.js';
import type { LaunchOptions } from '../apps/launcher/src/launch.js';
import { calledTools, lastResult, systemText, type ChatRequest, type ScriptedReply } from './scripted-model.js';

export const NUMBERS = [7, 11, 13, 29, 40];
export const ANSWER = `sum=${NUMBERS.reduce((a, b) => a + b, 0)}`;
const SUM = `awk '{for(i=1;i<=NF;i++)s+=$i} END{print "sum=" s}'`;
const json = (text: string): Record<string, unknown> => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; } };

/** 正常解出：讀材料 → 查 Skill 與經驗 → 計算 → 固定候選 → 獨立驗證 → 提交。 */
export function solvingModel(request: ChatRequest): ScriptedReply {
  const done = calledTools(request), call = (name: string, args: unknown, text = ''): ScriptedReply => ({ text, toolCalls: [{ name, arguments: args }] });
  if (systemText(request).includes('角色：verifier')) {
    if (!done.includes('ctf_job_run')) return call('ctf_job_run', { argv: ['sh', '-c', `${SUM} numbers.txt`] }, '在準備目錄重跑一次。');
    if (!done.includes('ctf_verification_report')) return call('ctf_verification_report', { judgment: 'verified', mode: 'reproduce', rationale: '重跑輸出與候選相同', sourceFlow: 'numbers.txt → awk → stdout',
      evidence: [{ kind: 'job', job: json(lastResult(request, 'ctf_job_run')).job, stream: 'stdout', necessary: true, context: '重現輸出' }] });
    return { text: '候選可由包內材料重現。' };
  }
  if (!done.length) return { reasoning: '先看題面與材料。', text: '先讀題面與材料。', toolCalls: [{ name: 'ctf_workspace_read', arguments: { path: 'materials/statement.md' } }, { name: 'ctf_workspace_read', arguments: { path: 'materials/numbers.txt' } }] };
  if (!done.includes('skill')) return { toolCalls: [{ name: 'skill', arguments: { name: 'recon-investigation' } }, { name: 'ctf_experience_search', arguments: { query: 'sum integers' } }] };
  if (!done.includes('ctf_note_write')) return call('ctf_note_write', { kind: 'fact', text: '材料是以空白分隔的整數，題目要求 sum=<總和>。' });
  if (!done.includes('ctf_job_run')) return call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', `${SUM} "$CTF_MATERIALS/numbers.txt"`] }] }, '計算總和。');
  if (!done.includes('ctf_artifact_publish')) return call('ctf_artifact_publish', { source: 'job', job: json(lastResult(request, 'ctf_job_run')).job, stream: 'stdout' });
  if (!done.includes('ctf_package_publish')) return call('ctf_package_publish', { candidate: { ref: json(lastResult(request, 'ctf_artifact_publish')).ref }, extraction: 'awk 加總後的整行輸出', argv: ['sh', '-c', `${SUM} numbers.txt`],
    files: [{ kind: 'material', name: 'numbers.txt', path: 'numbers.txt', purpose: 'input' }] });
  const version = json(lastResult(request, 'ctf_package_publish')).version;
  if (!done.includes('ctf_verify_candidate')) return call('ctf_verify_candidate', { version }, '送獨立驗證。');
  return call('ctf_completion_request', { version, result: json(lastResult(request, 'ctf_verify_candidate')).result }, '驗證通過，提交。');
}

/** 未完成：腳本失敗後承認缺口並停下，全程沒有提交。 */
export function unfinishedModel(request: ChatRequest): ScriptedReply {
  const done = calledTools(request);
  if (!done.length) return { text: '先試著計算。', toolCalls: [{ name: 'ctf_job_run', arguments: { probes: [{ name: 'p', argv: ['sh', '-c', 'echo "missing input" >&2; exit 3'] }] } }] };
  return { text: '計算腳本以 exit 3 結束，缺少輸入，無法得出答案。' };
}

export const judge: CompletionJudge = {
  id: 'offline-sum', scope: 'offline-sum', timeoutMs: 5000, limits: { attempts: { kind: 'limited', max: 3 } },
  submit: async ({ intent, challenge, bytes }) => bytes.toString('utf8') === ANSWER ? { intent, challenge, status: 'accepted', completed: true } : { intent, challenge, status: 'rejected', completed: false, rejection: 'wrong_answer' }
};

/** 在 `directory` 寫出材料、題目清單、模型設定與 profile，回傳 `launch()` 的參數。 */
export async function offlineTask(directory: string, modelUrl: string, extra: { budget?: Record<string, unknown>; profile?: Record<string, unknown>; model?: Record<string, unknown>; agents?: Record<string, unknown> } = {}): Promise<LaunchOptions> {
  await mkdir(directory, { recursive: true });
  const write = (name: string, value: unknown) => writeFile(join(directory, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  process.env.OFFLINE_MODEL_KEY = 'offline-model-key-0123456789';
  await write('numbers.txt', `${NUMBERS.slice(0, 3).join(' ')}\n${NUMBERS.slice(3).join(' ')}\n`);
  await write('challenges.json', { challenges: [{ id: 'offline-sum', title: '整數加總', statement: '把 numbers.txt 內所有整數加總，答案格式為 sum=<總和>。', materials: ['numbers.txt'] }] });
  await write('pi.json', { model: 'scripted/demo', providers: { scripted: { api: 'openai-completions', baseUrl: modelUrl, apiKey: '$OFFLINE_MODEL_KEY',
    models: { demo: { contextWindow: 128_000, maxTokens: 4000, ...extra.model } } } }, ...(extra.agents ? { agents: extra.agents } : {}) });
  await write('profile.json', { profileId: 'offline-demo', pi: { configPath: 'pi.json' }, challenges: 'challenges.json',
    budget: { wallClockMs: 60_000, maxSteps: 30, maxToolJobs: 5, maxObservableTokens: 200_000, maxProviderRetries: 1, maxContinuations: 1, ...extra.budget }, ...extra.profile });
  return { profile: join(directory, 'profile.json'), runsRoot: join(directory, 'runs'), experience: 'isolated', completionJudges: { 'offline-sum': judge } };
}
