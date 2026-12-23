/**
 * V23 行為基準測試的共用工具：固定時鐘、步驟紀錄、本機假目標、正規化與比對。
 * 正規化規則列在 `control-behavior-baseline.test.ts` 檔頭；`randomUUID` 的固定序列由各測試檔自行 mock（`vi.mock` 只能寫在測試檔）。
 * 比對沒有自動更新路徑：基準不同代表行為改變。
 */
import { expect, vi } from 'vitest';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ControlService } from '../../../apps/launcher/src/control-service.js';
import { createNativeFixture, type NativeFixtureOptions } from './native-dispatch-fixture.js';
import type { TempCleanup } from './temp-cleanup.js';

export const EPOCH = Date.UTC(2026, 0, 1);
/** 鍵路徑（可含外層鍵）；只比對緊接在後的十六進位值。 */
const TARGET_VOLATILE_KEYS: readonly string[][] = [['argFingerprint'], ['fingerprint'], ['version'], ['args_meta', 'sha256'], ['result_meta', 'sha256']];
/**
 * 等背景工作完成，且讓固定時鐘的推進與等待長短無關：條件未成立時恰好推進 50ms 一次，之後只用真實計時器輪詢。
 * 不能用 `vi.waitFor`——假時鐘下它每次輪詢都推進時間，audit 的 `at`／`t` 會隨機器負載漂移。
 */
export async function until(assertion: () => void, timeout = 8_000): Promise<void> {
  try { assertion(); return; } catch { /* 尚未成立 */ }
  vi.setSystemTime(Date.now() + 50);
  const deadline = performance.now() + timeout;
  for (;;) {
    await new Promise<void>(r => setTimeout(r, 10));
    try { assertion(); return; } catch (error) { if (performance.now() > deadline) throw error; }
  }
}

/** 本機假目標；回應不帶 Date 標頭，內容固定。`/hold/*` 不回應，直到清理。 */
export async function fakeTarget(temp: TempCleanup) {
  const held: ServerResponse[] = [];
  const server = createServer((req, res) => {
    res.sendDate = false;
    const path = req.url ?? '/';
    if (path.startsWith('/hold/')) { held.push(res); return; }
    if (path === '/redirect') { res.writeHead(302, { location: '/end', connection: 'close' }); res.end(); return; }
    if (path === '/reset') { req.socket.destroy(); return; }
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
    res.end(`synthetic body for ${path}\n`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  temp.register(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port, held: () => held.length };
}

export type Target = Awaited<ReturnType<typeof fakeTarget>>;

/** 步驟紀錄與固定時鐘：每步先推進時鐘，再記下回傳值或錯誤文字。 */
export function createSteps() {
  const steps: unknown[] = [];
  let now = EPOCH;
  const advance = (ms = 1000) => { vi.setSystemTime(now += ms); };
  const settle = (label: string, work: Promise<unknown>) => work.then(
    value => { steps.push([label, 'ok', value ?? null]); return value as any; },
    (error: Error) => { steps.push([label, 'error', error.message]); return undefined; });
  const step = (label: string, work: () => unknown) => { advance(); return settle(label, (async () => work())()); };
  return { steps, advance, settle, step };
}

/** audit、資源、用量與每步結果的正規化快照。 */
export function snapshot(service: ControlService, root: string, steps: unknown[], port?: number): unknown {
  return normalize(JSON.stringify({ steps, audit: service.audit, resources: service.resourceSnapshot(), usage: service.usageSnapshot() }), root, port);
}

export async function scenario(temp: TempCleanup, o: Omit<NativeFixtureOptions, 'runId'> = {}, target?: Target) {
  const f = createNativeFixture(temp, { runId: 'baseline', ...o, ...(target ? { url: target.url } : {}) });
  const { steps, advance, settle, step } = createSteps();
  let message = 0;
  const model = (sid: string, role: string, extra: object = {}) => step(`model.call ${sid}`, () =>
    f.c.handle(sid, 'model.call', { agent: role, provider: 'fake', model: 'model', requestKind: 'primary', messageID: `mm-${++message}`, ...extra }));
  const context = (sid: string, placement = 'chat.message') => step(`context ${sid} ${placement}`, () => f.prepare(sid, placement));
  const tool = (sid: string, name: string, args: object = {}) => step(`${name} ${sid}`, () => f.exec(sid, name, args));
  const dispatch = (child: string, opts: Parameters<typeof f.dispatch>[1] = {}) => step(`dispatch ${child}`, () => f.dispatch(child, opts));
  const finish = (child: string, state: 'completed' | 'error' = 'completed', id?: string) =>
    step(`finish ${child}`, () => f.finish(child, state, id));
  /** 等背景工作寫出指定的 audit，讓後續步驟的順序固定。 */
  const waitFor = (op: string, count = 1) => until(() => expect(f.ops(op).length).toBeGreaterThanOrEqual(count));

  const record = () => snapshot(f.c, f.root, steps, target?.port);
  return { f, step, settle, advance, model, context, tool, dispatch, finish, waitFor, record };
}

function normalize(raw: string, root: string, port?: number): unknown {
  let text = raw;
  for (const path of new Set([realpathSync(root), root])) text = text.replaceAll(path, '<ROOT>');
  text = text.replaceAll(process.execPath, '<NODE>');
  if (port !== undefined) {
    text = text.replaceAll(`127.0.0.1:${port}`, '127.0.0.1:<PORT>')
      .replace(new RegExp(`(\\\\*"port\\\\*":)${port}(?!\\d)`, 'g'), '$1"<PORT>"');
  }
  const placeholders = new Map<string, string>(), counts = new Map<string, number>();
  const placeholder = (kind: string, value: string) => {
    let found = placeholders.get(`${kind}\0${value}`);
    if (!found) {
      const n = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, n);
      placeholders.set(`${kind}\0${value}`, found = `<${kind}-${n}>`);
    }
    return found;
  };
  // context 全文是巢狀 JSON 字串，鍵的引號可能帶多層反斜線。
  text = text.replace(/(\\*"(?:durationMs|waitedMs)\\*":)\d+(?:\.\d+)?/g, '$10');
  for (const path of port === undefined ? [] : TARGET_VOLATILE_KEYS) {
    const key = path.map(k => `\\\\*"${k}\\\\*":`).join('\\{');
    text = text.replace(new RegExp(`(${key}\\\\*")([0-9a-f]{8,})`, 'g'), (_, head: string, value: string) => head + placeholder(path.join('.'), value));
  }
  return JSON.parse(text);
}

export function check(baseline: string, name: string, actual: unknown): void {
  const expected = JSON.parse(readFileSync(baseline, 'utf8')) as Record<string, unknown>;
  expect(JSON.stringify(actual, null, 1)).toBe(JSON.stringify(expected[name], null, 1));
}
