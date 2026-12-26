import { describe, expect, it } from 'vitest';
import { completionText, syncText, type DecisionFacts } from '../../apps/pi-extension/src/display.js';
import { renderHandBack } from './helpers/pi-extension-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// 決策行（decision facts）裡 context_pressure、hypothesis cadence 與首輪過半三組欄位的排版。
// 背景完成通知與同步 tool_result 兩條路徑都經正式的 Pi extension；非法值矩陣直接打在排版函式上。資料皆為合成。
const temp = useTempCleanup();
const fact = { role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };
const base = { remainingMs: 760_000, turnMs: 785_000, dispatches: { 'domain-solver': 1 }, packaged: false };
const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×1, packaged=no';
const render = (decisionFacts: unknown) => renderHandBack(temp, fact, decisionFacts);
/** 只有決策行，方便逐字比較。 */
const decisionLineOf = (decisionFacts: unknown) => syncText({ decisionFacts: decisionFacts as DecisionFacts }).split('\n').at(-1);
const pressure = (fields: Record<string, unknown>) =>
  ({ ...base, contextPressure: { promptTokens: null, contextLimit: null, ratio: null, effectiveMaxTokens: null, recommendFreshSession: true, ...fields } });
const pressureToken = (...parts: string[]) => `${line}, context_pressure=true(${[...parts, 'recommend_fresh_session=true'].join(',')})`;

describe('decisionLine context pressure token', () => {
  it('T4a-11 renders the fixed key/value token on background and sync paths, omitting null subkeys', async () => {
    const full = await render(pressure({ promptTokens: 96_000, contextLimit: 128_000, ratio: 0.75, effectiveMaxTokens: 1024 }));
    const expectedFull = pressureToken('prompt=96000', 'limit=128000', 'ratio=0.75', 'max_tokens=1024');
    expect(full.prompt.endsWith('\n' + expectedFull)).toBe(true);
    expect(full.after.endsWith('\n' + expectedFull)).toBe(true);

    const lowCap = await render(pressure({ effectiveMaxTokens: 1024 }));
    const expectedLow = pressureToken('max_tokens=1024');
    expect(lowCap.prompt.endsWith('\n' + expectedLow)).toBe(true);
    expect(lowCap.after.endsWith('\n' + expectedLow)).toBe(true);

    const ratioOnly = await render(pressure({ promptTokens: 96_000, contextLimit: 128_000, ratio: 0.74999 }));
    const expectedRatio = pressureToken('prompt=96000', 'limit=128000', 'ratio=0.75');
    expect(ratioOnly.prompt.endsWith('\n' + expectedRatio)).toBe(true);
    expect(ratioOnly.after.endsWith('\n' + expectedRatio)).toBe(true);
  });

  it('T4a-11 is character-for-character unchanged without a trigger and never echoes illegal values or free text', async () => {
    const absent = await render(base);
    expect(absent.prompt.endsWith('\n' + line)).toBe(true);
    expect(absent.after.endsWith('\n' + line)).toBe(true);

    const notAdvisory = await render(pressure({ promptTokens: 96_000, contextLimit: 128_000, ratio: 0.75, effectiveMaxTokens: 1024, recommendFreshSession: false }));
    expect(notAdvisory.prompt.endsWith('\n' + line)).toBe(true);
    expect(notAdvisory.after.endsWith('\n' + line)).toBe(true);

    const SECRET = 'fictional-plugin-context-secret-0123456789';
    const illegal = await render(pressure({ promptTokens: -1, contextLimit: 0, ratio: 'evil', effectiveMaxTokens: 1.5, note: SECRET }));
    const expectedIllegal = pressureToken();
    expect(illegal.prompt.endsWith('\n' + expectedIllegal)).toBe(true);
    expect(illegal.after.endsWith('\n' + expectedIllegal)).toBe(true);
    expect(illegal.prompt).not.toContain(SECRET);
    expect(illegal.after).not.toContain(SECRET);
  });

  it('T4a-11 judges each subkey on its own: illegal values drop only that key and the legal boundaries stay', () => {
    // NaN 與 Infinity 過不了 JSON 傳輸，所以直接打在排版函式上。
    const MARKER = 'fictional-pressure-marker-0123456789';
    const notCounts = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '2', true, undefined, MARKER];
    for (const [key, token, below] of [['promptTokens', 'prompt=0', []], ['contextLimit', 'limit=1', [0]], ['effectiveMaxTokens', 'max_tokens=1', [0]]] as const) {
      expect(decisionLineOf(pressure({ [key]: below.length ? 1 : 0 })), key).toBe(pressureToken(token));
      for (const value of [...notCounts, ...below]) expect(decisionLineOf(pressure({ [key]: value })), `${key}=${String(value)}`).toBe(pressureToken());
    }
    expect(decisionLineOf(pressure({ ratio: 0 }))).toBe(pressureToken('ratio=0.00'));
    for (const value of [-0.1, Number.NaN, Number.POSITIVE_INFINITY, '0.5', undefined, MARKER])
      expect(decisionLineOf(pressure({ ratio: value })), `ratio=${String(value)}`).toBe(pressureToken());
    for (const value of [false, 'true', 1, undefined])
      expect(decisionLineOf(pressure({ promptTokens: 5, recommendFreshSession: value })), `recommend=${String(value)}`).toBe(line);
  });
});

describe('decisionLine hypothesis cadence and first-turn half-elapsed tokens', () => {
  /** 兩條路徑的結果事實區塊，同一組事實。 */
  const renderPaths = async (decisionFacts: unknown) => {
    const { prompt, after } = await render(decisionFacts);
    return { prompt, sync: after };
  };
  const outsideJson = (path: string) => JSON.stringify(path === 'sync' ? { callID: 'call', ...fact } : { ref: 'ref', ...fact });

  it.each([
    [0, false], [3, false], [0, true], [Number.MAX_SAFE_INTEGER, true]
  ])('renders %i/%s identically on both paths, between the checkpoint and the context pressure, outside the JSON', async (experimentsSinceHypothesis, hypothesisWritten) => {
    const token = `, experiments_since_hypothesis=${experimentsSinceHypothesis}, hypothesis_written=${hypothesisWritten}`;
    for (const [path, text] of Object.entries(await renderPaths({ ...base, experimentsSinceHypothesis, hypothesisWritten }))) {
      expect(text.endsWith(`\n${line}${token}`), path).toBe(true);
      expect(text, path).toContain(outsideJson(path));
      expect(text, path).not.toMatch(/experimentsSinceHypothesis|hypothesisWritten/);
    }
    const full = await renderPaths({ ...pressure({ effectiveMaxTokens: 1024 }), experimentsSinceHypothesis, hypothesisWritten, checkpointReason: 'turn_model_calls', heavyReasoningSteps: 2 });
    for (const [path, text] of Object.entries(full))
      expect(text.endsWith(`\n${line}, checkpoint=turn_model_calls, heavy_reasoning_steps=2${token}, context_pressure=true(max_tokens=1024,recommend_fresh_session=true)`), path).toBe(true);
  });

  it('a missing or illegal half drops the whole pair and leaves the line character for character unchanged', async () => {
    const MARKER = 'fictional-cadence-marker-0123456789';
    // NaN and Infinity do not survive the JSON transport, so the formatter itself is checked for every value.
    const numbers: unknown[] = [undefined, null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '2', MARKER, true];
    const flags: unknown[] = [undefined, null, 0, 1, 'true', MARKER];
    const pairs = [...numbers.map(n => ({ experimentsSinceHypothesis: n, hypothesisWritten: true })), ...flags.map(w => ({ experimentsSinceHypothesis: 2, hypothesisWritten: w }))];
    const plain = syncText({ decisionFacts: base });
    expect(plain.endsWith(`\n${line}`)).toBe(true);
    for (const pair of pairs) {
      const decisionFacts = { ...base, ...pair } as DecisionFacts;
      expect(syncText({ decisionFacts }), String(Object.values(pair))).toBe(plain);
      expect(completionText({ ref: 'ref', ...fact, decisionFacts }).endsWith(`\n${line}`), String(Object.values(pair))).toBe(true);
    }
    for (const pair of [{ experimentsSinceHypothesis: 2 }, { hypothesisWritten: true }, { experimentsSinceHypothesis: MARKER, hypothesisWritten: MARKER }])
      for (const [path, text] of Object.entries(await renderPaths({ ...base, ...pair }))) {
        expect(text.endsWith(`\n${line}`), path).toBe(true);
        expect(text, path).not.toContain(MARKER);
      }
  });

  const HALF_TOKEN = ', first_turn_half_elapsed_no_candidate=true';
  it('V26.2: renders the first-turn half-elapsed fact identically on both paths, after the cadence and before the context pressure', async () => {
    const cadence = { experimentsSinceHypothesis: 3, hypothesisWritten: false }, cadenceToken = ', experiments_since_hypothesis=3, hypothesis_written=false';
    const { contextPressure } = pressure({ effectiveMaxTokens: 1024 });
    const pressureSuffix = ', context_pressure=true(max_tokens=1024,recommend_fresh_session=true)';
    for (const [extra, tokens] of [
      [{}, HALF_TOKEN],
      [{ ...cadence, contextPressure }, `${cadenceToken}${HALF_TOKEN}${pressureSuffix}`],
      [{ ...cadence, contextPressure, checkpointReason: 'turn_model_calls', heavyReasoningSteps: 2 }, `, checkpoint=turn_model_calls, heavy_reasoning_steps=2${cadenceToken}${HALF_TOKEN}${pressureSuffix}`]
    ] as const)
      for (const [path, text] of Object.entries(await renderPaths({ ...base, ...extra, firstTurnHalfElapsedNoCandidate: true }))) {
        expect(text.endsWith(`\n${line}${tokens}`), path).toBe(true);
        expect(text, path).toContain(outsideJson(path));
        expect(text, path).not.toContain('firstTurnHalfElapsedNoCandidate');
      }
  });

  it('V26.2: anything but a strict true leaves the line character for character unchanged and is never echoed', async () => {
    const MARKER = 'fictional-half-elapsed-marker-0123456789';
    // As above, NaN and Infinity are checked on the formatter because the JSON transport would turn them into null.
    const illegal: unknown[] = [undefined, false, null, 0, 1, 'true', Number.NaN, Number.POSITIVE_INFINITY, { value: MARKER }, MARKER];
    const completion = { ref: 'ref', ...fact };
    for (const value of illegal) {
      const decisionFacts = { ...base, firstTurnHalfElapsedNoCandidate: value } as DecisionFacts;
      expect(syncText({ decisionFacts }), String(value)).toBe(syncText({ decisionFacts: base }));
      expect(completionText({ ...completion, decisionFacts }), String(value)).toBe(completionText({ ...completion, decisionFacts: base }));
    }
    const plain = await renderPaths(base);
    for (const value of [false, 1, 'true', { value: MARKER }, MARKER]) expect(await renderPaths({ ...base, firstTurnHalfElapsedNoCandidate: value }), String(value)).toEqual(plain);
  });
});
