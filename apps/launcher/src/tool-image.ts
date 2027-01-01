// 工具映像的查驗與給模型看的摘要：唯一直接呼叫 docker 的啟動步驟，單獨放置。
import { execFileSync } from 'node:child_process';
import { Blocked } from './blocked.js';
import type { HostEnvironment } from './host-env.js';
import { TOOL_INVENTORY_PATH } from './job-tools.js';
import { sha256 } from './files.js';

/** Image id and inventory hash recorded as run evidence; the containers run the image by id, not by a movable tag. */
export async function inspectToolImage(image: string, hostEnv?: HostEnvironment) {
  const docker = (...args: string[]) => execFileSync(hostEnv?.docker ?? 'docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 << 20 });
  let id: string, inventory: string;
  try {
    id = docker('image', 'inspect', '--format', '{{.Id}}', image).trim();
    inventory = docker('run', '--rm', ...(hostEnv?.containerPlatformArgs() ?? []), '--network', 'none', id, 'cat', TOOL_INVENTORY_PATH);
  } catch { throw new Blocked(`tool image unavailable: ${image}`); }
  return { image, id, inventoryPath: TOOL_INVENTORY_PATH, inventorySha256: sha256(inventory), inventory: JSON.parse(inventory) as unknown };
}

/** Builds a concise tool environment summary for job.run description without leaking host paths. */
export function formatToolSummary(inventory: unknown, mounts?: ReadonlyArray<{ source: string; target: string }>): string | undefined {
  let base: string | undefined;
  if (inventory && typeof inventory === 'object') {
    const rec = inventory as Record<string, unknown>;
    if (typeof rec.summary === 'string' && rec.summary.trim()) {
      base = rec.summary.trim();
    } else if (Array.isArray(rec.tools)) {
      const counts = new Map<string, number>();
      for (const entry of rec.tools) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as Record<string, unknown>;
        if (item.status !== 'installed' || typeof item.capability !== 'string' || !item.capability) continue;
        counts.set(item.capability, (counts.get(item.capability) ?? 0) + 1);
      }
      const cats = [...counts.entries()].map(([cap, n]) => `${cap}(${n})`);
      if (cats.length) base = `Tool image ready: ${cats.join(', ')}`;
    }
  }
  const mountTargets = mounts?.map(m => m.target).filter((t, i, arr) => t && arr.indexOf(t) === i) ?? [];
  const depsNote = mountTargets.length ? `Mounted deps: ${mountTargets.join(', ')}` : undefined;
  if (!base && !depsNote) return undefined;
  return [base, depsNote].filter(Boolean).join('\n');
}
