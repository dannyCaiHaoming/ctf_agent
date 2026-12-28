import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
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
