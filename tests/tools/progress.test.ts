import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { Experience } from '../../apps/launcher/src/memory.js';
import { formatDuration, formatProgressLine, PROGRESS_INTERVAL_MS, startProgressReporter, type ProgressSink, type ProgressSnapshot } from '../../apps/launcher/src/progress.js';
import { solvingModel } from '../../fixtures/offline-task.js';
import type { ChatRequest, ScriptedReply } from '../../fixtures/scripted-model.js';
import { sleep } from '../helpers/async-utils.js';
import { allFiles, offlineRun } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

// 順序不能反：`restoreAllMocks` 會把先前案例的全域 spy 再還原一次；fake timers 還裝著時被蓋掉，`useRealTimers` 會把 `setInterval` 整個刪除。
const temp = useTempCleanup({ after: () => { vi.useRealTimers(); vi.restoreAllMocks(); } });

const snapshot = (over: Partial<ProgressSnapshot> = {}): ProgressSnapshot => ({
  runId: 'run_1', elapsedMs: 300_000, remainingSeconds: 3900, modelCalls: 12, maxSteps: 30, observableTokens: 4500, maxObservableTokens: 200_000,
  usageUnavailable: 0, jobs: 2, maxToolJobs: 5, challenges: [{ id: 'a', state: 'running' }], ...over
});

/** 真實的 Writable：預設立刻完成寫入，`manual` 則扣住完成回呼，由測試決定何時、以什麼結果呼叫。 */
function recordingSink(mode: 'auto' | 'manual' = 'auto') {
  const chunks: string[] = [], pending: ((error?: Error | null) => void)[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      if (mode === 'auto') callback(); else pending.push(callback);
    }
  });
  return { sink, chunks, pending };
}

describe('格式', () => {
  it('formatDuration：不滿一小時用分秒，之後加小時；負值與非有限值當 0', () => {
    const cases: [number, string][] = [
      [0, '0m00s'], [999, '0m00s'], [1000, '0m01s'], [59_999, '0m59s'], [PROGRESS_INTERVAL_MS, '5m00s'], [3_599_999, '59m59s'],
      [3_600_000, '1h00m00s'], [3_900_000, '1h05m00s'], [36_061_000, '10h01m01s'], [-1, '0m00s'], [Number.NaN, '0m00s'], [Number.POSITIVE_INFINITY, '0m00s']
    ];
    expect(cases.map(([ms]) => formatDuration(ms))).toEqual(cases.map(([, text]) => text));
  });

  it('一行列出共用計數與每題的狀態', () => {
    const challenges: ProgressSnapshot['challenges'] = [
      { id: 'a', state: 'running' }, { id: 'b', state: 'solved' }, { id: 'c', state: 'candidate_only' },
      { id: 'd', state: 'unknown' }, { id: 'e', state: 'unsolved' }, { id: 'f', state: 'error' }
    ];
    expect(formatProgressLine(snapshot({ challenges })))
      .toBe('[progress] run=run_1 elapsed=5m00s left=1h05m00s steps=12/30 tokens=4500/200000 jobs=2/5 challenges=a:running,b:solved,c:candidate_only,d:unknown,e:unsolved,f:error');
  });

  it('有呼叫沒回報用量時標成下界或 unavailable，不以 0 代替', () => {
    const line = (observableTokens: number, usageUnavailable: number) => formatProgressLine(snapshot({ observableTokens, usageUnavailable }));
    expect(line(0, 0)).toContain(' tokens=0/200000 ');
    expect(line(0, 2)).toContain(' tokens=unavailable(2)/200000 ');
    expect(line(0, 2)).not.toContain('tokens=0');
    expect(line(500, 1)).toContain(' tokens>=500/200000(unavail=1) ');
  });
});

describe('回報器', () => {
  it('每 5 分鐘一行；停止後不再寫，重複停止無副作用', async () => {
    vi.useFakeTimers();
    const { sink, chunks } = recordingSink(), source = vi.fn(() => snapshot());
    expect(PROGRESS_INTERVAL_MS).toBe(300_000);
    const reporter = startProgressReporter({ snapshot: source, sink });
    expect(sink.listenerCount('error')).toBe(1);
    expect(chunks).toEqual([]);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(chunks).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(chunks).toEqual([`${formatProgressLine(snapshot())}\n`]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(chunks).toHaveLength(2);

    reporter.stop();
    expect(sink.listenerCount('error')).toBe(0);
    reporter.stop();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(chunks).toHaveLength(2);
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('timer 不讓行程留著，停止時清掉', () => {
    const set = vi.spyOn(globalThis, 'setInterval'), clear = vi.spyOn(globalThis, 'clearInterval');
    const reporter = startProgressReporter({ snapshot, sink: recordingSink().sink });
    const timer = set.mock.results[0]!.value as NodeJS.Timeout;
    expect(set.mock.calls[0]![1]).toBe(PROGRESS_INTERVAL_MS);
    expect(timer.hasRef()).toBe(false);
    reporter.stop();
    expect(clear).toHaveBeenCalledWith(timer);
  });

  it('週期必須是正的有限數；拒絕時不建 timer 也不留監聽', () => {
    const { sink } = recordingSink(), set = vi.spyOn(globalThis, 'setInterval');
    for (const intervalMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => startProgressReporter({ snapshot, sink, intervalMs })).toThrow(RangeError);
    expect(set).not.toHaveBeenCalled();
    expect(sink.listenerCount('error')).toBe(0);
  });

  it('sanitize 套在格式化之後、寫出之前', async () => {
    vi.useFakeTimers();
    const { sink, chunks } = recordingSink(), sanitize = vi.fn((line: string) => line.replace('run_1', '[redacted]'));
    const reporter = startProgressReporter({ snapshot, sink, sanitize, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    reporter.stop();
    expect(sanitize.mock.calls).toEqual([[formatProgressLine(snapshot())]]);
    expect(chunks).toEqual([`${formatProgressLine(snapshot({ runId: '[redacted]' }))}\n`]);
  });

  it.each(['write', 'snapshot', 'sanitize'] as const)('%s 同步拋錯：不向外拋，停掉回報並移除監聽', async failing => {
    vi.useFakeTimers();
    const { sink } = recordingSink(), write = vi.spyOn(sink, 'write');
    const fail = (at: typeof failing) => { if (failing === at) throw new Error('boom'); };
    if (failing === 'write') write.mockImplementation(() => { throw new Error('boom'); });
    const source = vi.fn(() => { fail('snapshot'); return snapshot(); });
    const reporter = startProgressReporter({ snapshot: source, sanitize: line => { fail('sanitize'); return line; }, sink, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(100);
    expect(source).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(failing === 'write' ? 1 : 0);
    expect(sink.listenerCount('error')).toBe(0);
    reporter.stop();
  });

  it('寫入在途時跳過之後的週期；停止後等回呼成功才移除監聽', async () => {
    vi.useFakeTimers();
    const { sink, pending } = recordingSink('manual'), write = vi.spyOn(sink, 'write');
    const reporter = startProgressReporter({ snapshot, sink, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(50);
    expect(write).toHaveBeenCalledTimes(1);
    reporter.stop();
    expect(sink.listenerCount('error')).toBe(1);
    pending[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.listenerCount('error')).toBe(0);
  });

  it('停止後回呼才帶 EPIPE：監聽撐到隨後的 error 事件收到才移除', async () => {
    vi.useFakeTimers();
    const { sink, pending } = recordingSink('manual'), write = vi.spyOn(sink, 'write'), emit = vi.spyOn(sink, 'emit');
    const reporter = startProgressReporter({ snapshot, sink, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(50);
    expect(write).toHaveBeenCalledTimes(1);
    reporter.stop();
    pending[0]!(new Error('EPIPE'));
    // 事件還沒發出；這時移除監聽會變成未捕捉例外。
    expect(sink.listenerCount('error')).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ message: 'EPIPE' }));
    expect(sink.listenerCount('error')).toBe(0);
  });

  it('error 事件早於回呼：監聽留到回呼收尾', async () => {
    vi.useFakeTimers();
    const { sink, pending } = recordingSink('manual'), write = vi.spyOn(sink, 'write');
    startProgressReporter({ snapshot, sink, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    sink.destroy(new Error('EPIPE'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.listenerCount('error')).toBe(1);
    pending[0]!(new Error('EPIPE'));
    expect(sink.listenerCount('error')).toBe(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('閒置時收到 error 事件：停掉回報並移除監聽', async () => {
    vi.useFakeTimers();
    const { sink, chunks } = recordingSink();
    startProgressReporter({ snapshot, sink, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    sink.destroy(new Error('EPIPE'));
    await vi.advanceTimersByTimeAsync(50);
    expect(chunks).toHaveLength(1);
    expect(sink.listenerCount('error')).toBe(0);
  });

  it.each(['destroyed', 'ended', 'not writable'] as const)('sink %s：不寫入也不拋錯', async state => {
    vi.useFakeTimers();
    const { sink } = recordingSink();
    if (state === 'destroyed') sink.destroy();
    else if (state === 'ended') sink.end();
    else Object.defineProperty(sink, 'writable', { value: false });
    const write = vi.spyOn(sink, 'write');
    const reporter = startProgressReporter({ snapshot, sink, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(50);
    reporter.stop();
    expect(write).not.toHaveBeenCalled();
    expect(sink.listenerCount('error')).toBe(0);
  });
});

describe('同一 sink 的多個回報器', () => {
  /** 寫入回呼全部扣住，可用任意順序完成；`Writable` 會自己排序，做不出逆序。 */
  function heldSink() {
    const callbacks: Array<(error?: Error | null) => void> = [];
    const sink = Object.assign(new EventEmitter(), {
      destroyed: false, writable: true, writableEnded: false,
      write: (_line: string, callback: (error?: Error | null) => void) => { callbacks.push(callback); return true; }
    });
    return { sink: sink as unknown as ProgressSink & EventEmitter, callbacks };
  }

  it.each(['正常完成', '回呼先報錯、之後才發 error', 'error 事件先到'] as const)('只掛一個 error listener；%s並以逆序完成後回到原數量', async path => {
    vi.useFakeTimers();
    const { sink, callbacks } = heldSink(), own = () => {};
    sink.on('error', own);
    const reporters = Array.from({ length: 13 }, () => startProgressReporter({ snapshot, sink, intervalMs: 10 }));
    expect(sink.listenerCount('error')).toBe(2);
    await vi.advanceTimersByTimeAsync(10);
    expect(callbacks).toHaveLength(13);
    const failure = new Error('EPIPE');
    if (path === 'error 事件先到') sink.emit('error', failure);
    for (const callback of [...callbacks].reverse()) callback(path === '正常完成' ? null : failure);
    // 寫入失敗的回呼之後，監聽要留到事件收到為止。
    if (path === '回呼先報錯、之後才發 error') {
      expect(sink.listenerCount('error')).toBe(2);
      sink.emit('error', failure);
    }
    if (path === '正常完成') {
      for (const reporter of reporters.slice(0, -1)) reporter.stop();
      expect(sink.listenerCount('error')).toBe(2);
      reporters.at(-1)!.stop();
    }
    expect(sink.listeners('error')).toEqual([own]);
    await vi.advanceTimersByTimeAsync(50);
    expect(callbacks).toHaveLength(13);
  });
});

/**
 * 收下寫到 stderr 的 `[progress]` 行（其他內容照常寫出），並把 5 分鐘週期縮成 15ms。
 * `onLine` 丟錯即模擬寫入同步失敗。由檔案頂端的 `after` 還原。
 */
function captureProgress(onLine: () => void = () => {}) {
  const lines: string[] = [], timers: unknown[] = [], cleared: unknown[] = [];
  const write = process.stderr.write.bind(process.stderr) as (...args: unknown[]) => boolean;
  const realSetInterval = globalThis.setInterval, realClearInterval = globalThis.clearInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void, ms?: number) => {
    const timer = realSetInterval(handler, ms === PROGRESS_INTERVAL_MS ? 15 : ms);
    if (ms === PROGRESS_INTERVAL_MS) timers.push(timer);
    return timer;
  }) as typeof setInterval);
  vi.spyOn(globalThis, 'clearInterval').mockImplementation(timer => { cleared.push(timer); realClearInterval(timer); });
  vi.spyOn(process.stderr, 'write').mockImplementation((...args: unknown[]) => {
    const [chunk] = args, done = args.at(-1);
    if (!String(chunk).includes('[progress]')) return write(...args);
    lines.push(String(chunk));
    onLine();
    if (typeof done === 'function') process.nextTick(done as () => void);
    return true;
  });
  return { lines, timers, cleared };
}

const MODEL_KEY = 'offline-model-key-0123456789';
const LINE = /^\[progress\] run=run elapsed=\d+m\d\ds left=\d+m\d\ds steps=\d+\/30 tokens=\d+\/200000 jobs=\d+\/5 challenges=offline-sum:(running|solved)\n$/;
/** 金鑰、模型端點、答案、模型文字與題名都不該出現在進展行。 */
const expectNoLeak = (lines: string[]) => {
  for (const text of [MODEL_KEY, '127.0.0.1', 'sum=', '先讀題面與材料', '整數加總']) expect(lines.join('')).not.toContain(text);
};
/** 第一次回覆延後，讓 run 一定跨過幾個週期。 */
const slowStart = (request: ChatRequest, index: number): ScriptedReply => ({ ...solvingModel(request), ...(index === 1 ? { delayMs: 200 } : {}) });

describe('launch 接線（真實 launch() 與假模型，只證明工程鏈路）', () => {
  it('執行中把進展寫到 stderr，結束即停；結果、紀錄與 stdout 不受影響', async () => {
    const progress = captureProgress(), stdout = vi.spyOn(process.stdout, 'write'), listeners = process.stderr.listenerCount('error');
    // 收尾時的經驗寫入放慢：題目已結束、run 還沒返回的這段時間仍要回報。
    const save = Experience.prototype.save;
    vi.spyOn(Experience.prototype, 'save').mockImplementation(async function (this: Experience, entry) { await sleep(100); return save.call(this, entry); });
    const { result, state, dir } = await offlineRun(temp, slowStart, { profile: { experience: { save: true } } });
    const written = progress.lines.length;

    expect(written).toBeGreaterThan(1);
    for (const line of progress.lines) expect(line).toMatch(LINE);
    expect(progress.lines[0]).toContain('challenges=offline-sum:running');
    expect(progress.lines.at(-1)).toContain('challenges=offline-sum:solved');
    expectNoLeak(progress.lines);

    await sleep(60);
    expect(progress.lines).toHaveLength(written);
    expect(progress.timers).toHaveLength(1);
    expect(progress.cleared).toContain(progress.timers[0]);
    expect(process.stderr.listenerCount('error')).toBe(listeners);

    expect(result).toMatchObject({ code: 0, status: 'completed' });
    expect(state).toMatchObject({ challenges: [{ challenge: 'offline-sum', outcome: 'solved', endReason: 'solved' }], problems: [], traceComplete: true });
    expect(Object.keys(state).sort()).toEqual(['challenges', 'endedAt', 'limits', 'modelRequests', 'problems', 'runId', 'startedAt', 'status', 'stopReason', 'traceComplete', 'usage']);
    expect(stdout.mock.calls.filter(([chunk]) => String(chunk).includes('[progress]'))).toEqual([]);
    expect(allFiles(dir).filter(file => readFileSync(file, 'utf8').includes('[progress]'))).toEqual([]);
  });

  it('使用者停止：返回時 timer 已清，之後不再寫', async () => {
    const controller = new AbortController();
    // 請求已送到假模型後才停止，讓被取消的一定是在途請求，不受會話開啟快慢影響。
    let requested = false;
    const progress = captureProgress(() => { if (requested) setImmediate(() => controller.abort()); });
    const { result } = await offlineRun(temp, () => { requested = true; return { hang: true }; }, {}, { signal: controller.signal });
    const written = progress.lines.length;
    expect(result.status).toBe('cancelled');
    expect(written).toBeGreaterThan(0);
    expectNoLeak(progress.lines);
    await sleep(60);
    expect(progress.lines).toHaveLength(written);
    expect(progress.cleared).toContain(progress.timers[0]);
  });

  it('stderr 同步寫入失敗：只試這一次，run 照常完成', async () => {
    const progress = captureProgress(() => { throw new Error('EPIPE'); }), listeners = process.stderr.listenerCount('error');
    const { result, state } = await offlineRun(temp, slowStart);
    expect(progress.lines).toHaveLength(1);
    expect(result).toMatchObject({ code: 0, status: 'completed' });
    expect(state).toMatchObject({ challenges: [{ challenge: 'offline-sum', outcome: 'solved' }], problems: [], traceComplete: true });
    expect(process.stderr.listenerCount('error')).toBe(listeners);
  });

  it('模型不回報用量時，進展行標示 unavailable', async () => {
    const progress = captureProgress();
    const noUsage = (request: ChatRequest, index: number): ScriptedReply => ({ ...solvingModel(request), usage: null, ...(index <= 2 ? { delayMs: 100 } : {}) });
    const { result } = await offlineRun(temp, noUsage);
    expect(result.status).toBe('completed');
    expect(progress.lines.some(line => / tokens=unavailable\(\d+\)\/200000 /.test(line))).toBe(true);
    expectNoLeak(progress.lines);
  });

  it('進展行經過 redactor：run id 恰好等於模型金鑰時也只印遮蔽標記', async () => {
    const progress = captureProgress();
    await offlineRun(temp, () => ({ text: '停止', delayMs: 100 }), {}, { runId: MODEL_KEY });
    expect(progress.lines.length).toBeGreaterThan(0);
    for (const line of progress.lines) expect(line).toContain('run=[redacted:credential] ');
    expectNoLeak(progress.lines);
  });
});
