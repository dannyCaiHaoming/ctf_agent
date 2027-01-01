import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchBatch, type BatchItemResult, type BatchOptions, type BatchReport, type BatchResult } from '../../apps/launcher/src/batch.js';
import { launch, type LaunchOptions, type LaunchResult } from '../../apps/launcher/src/launch.js';
import { offlineTask } from '../../fixtures/offline-task.js';
import { startScriptedModel, type ChatRequest, type ReceivedRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
import type { TempCleanup } from './temp-cleanup.js';

export interface OfflineRun { result: LaunchResult; received: ReceivedRequest[]; view: RunView; state: Record<string, any>; dir: string }

/** 用假模型真的跑一次 `launch()`；回傳假模型實際收到的請求與保存下來的紀錄，兩者可互相核對。 */
export async function offlineRun(temp: TempCleanup, reply: (request: ChatRequest, index: number) => ScriptedReply, extra: Parameters<typeof offlineTask>[2] = {}, options: Partial<LaunchOptions> = {}): Promise<OfflineRun> {
  const model = await startScriptedModel(reply);
  temp.register(() => model.close());
  const task = await offlineTask(temp.tempDir('offline-run-'), model.url, extra);
  const result = await launch({ ...task, allowHostJobs: true, runId: 'run', ...options }), dir = result.runDir!;
  return { result, received: model.requests, view: RunView.open(dir), state: JSON.parse(readFileSync(join(dir, 'state/run.json'), 'utf8')), dir };
}

export const allFiles = (dir: string): string[] => readdirSync(dir).flatMap(name => { const path = join(dir, name); return statSync(path).isDirectory() ? allFiles(path) : [path]; });
export const call = (name: string, args: unknown, text = ''): ScriptedReply => ({ text, toolCalls: [{ name, arguments: args }] });

// ---- 批次 ----------------------------------------------------------------------------------------------------------

/** 題目以標題裡的記號區分（開場任務訊息帶標題、不帶題面）；假模型據此知道某次請求屬於哪一題。 */
export const owner = (request: ChatRequest): string => /challenge-mark-([a-z0-9]+)/.exec(JSON.stringify(request.messages))?.[1] ?? '';

export interface BatchFixtureInput {
  /** 題目 id（小寫英數）；`entry` 可覆寫或追加欄位。 */
  ids: readonly string[];
  reply: (request: ChatRequest, index: number) => ScriptedReply;
  entry?: (id: string) => Record<string, unknown>;
  budget?: Record<string, unknown>;
  profile?: Record<string, unknown>;
  files?: Readonly<Record<string, string>>;
}

export async function batchFixture(temp: TempCleanup, input: BatchFixtureInput) {
  const model = await startScriptedModel(input.reply);
  temp.register(() => model.close());
  const dir = realpathSync(temp.tempDir('batch-run-'));
  const write = async (name: string, value: unknown) => {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  };
  process.env.OFFLINE_MODEL_KEY = 'offline-model-key-0123456789';
  for (const [name, content] of Object.entries(input.files ?? {})) await write(name, content);
  await write('challenges.json', { challenges: input.ids.map(id => ({ id, title: `challenge-mark-${id}`, statement: `題目 ${id}`, ...input.entry?.(id) })) });
  await write('pi.json', { model: 'scripted/demo', providers: { scripted: { api: 'openai-completions', baseUrl: model.url, apiKey: '$OFFLINE_MODEL_KEY', models: { demo: { contextWindow: 128_000, maxTokens: 4000 } } } } });
  await write('profile.json', { profileId: 'batch-test', pi: { configPath: 'pi.json' }, challenges: 'challenges.json',
    budget: { wallClockMs: 60_000, maxSteps: 60, maxToolJobs: 12, maxObservableTokens: 400_000, maxContinuations: 0, maxProviderRetries: 0, ...input.budget }, ...input.profile });
  const options: BatchOptions = { profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), allowHostJobs: true };
  return { dir, model, options };
}

export interface BatchRun { result: BatchResult; report: BatchReport; item(id: string): BatchItemResult; view(id: string): RunView; state(id: string): Record<string, any> }

export function readBatch(result: BatchResult): BatchRun {
  const item = (id: string) => result.items.find(i => i.challenge === id)!;
  return {
    result, report: JSON.parse(readFileSync(join(result.batchDir!, 'batch.json'), 'utf8')) as BatchReport, item,
    view: id => RunView.open(item(id).runDir!), state: id => JSON.parse(readFileSync(join(item(id).runDir!, 'state/run.json'), 'utf8'))
  };
}

export async function offlineBatch(temp: TempCleanup, input: BatchFixtureInput, options: Partial<BatchOptions> = {}) {
  const fixture = await batchFixture(temp, input);
  return { ...fixture, ...readBatch(await launchBatch({ ...fixture.options, ...options })) };
}
