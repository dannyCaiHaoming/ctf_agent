/**
 * 無害離線示範：用本機假模型跑一次成功與一次未完成的 run，不連任何真實模型或目標。
 *
 *   npx tsx scripts/offline-demo.ts [輸出目錄] [工具映像]
 *
 * 給了工具映像時 job 在無網路容器內執行，否則直接在宿主執行示範用的 awk。
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launch } from '../apps/launcher/src/launch.js';
import { offlineTask, solvingModel, unfinishedModel } from '../fixtures/offline-task.js';
import { startScriptedModel } from '../fixtures/scripted-model.js';

const root = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'ctf-agent-demo-')), image = process.argv[3];
for (const [name, script] of [['solved', solvingModel], ['unfinished', unfinishedModel]] as const) {
  const model = await startScriptedModel(script);
  try {
    const result = await launch({ ...await offlineTask(join(root, name), model.url), runId: name, ...(image ? { toolImage: image } : { allowHostJobs: true }) });
    console.log(`${name}: ${JSON.stringify(result)}`);
    console.log(`  npx tsx scripts/trace.ts ${result.runDir}`);
  } finally { await model.close(); }
}
