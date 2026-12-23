import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { useTempCleanup } from '../contract/helpers/temp-cleanup.js';
import { MARK, SCRIPT, SECTIONS, asRecord, check, createReplaySynth, parseRunReplay, replayV2, sectionQuality } from '../contract/helpers/replay-synth.js';

// `post-fix-verify.py check --replay-metrics --replay-metrics-version 2` over synthetic run directories (helpers/replay-synth).
// Every id, role, reason, ref and name below is fictional; no model, no container, no network.
const temp = useTempCleanup();
/** Golden bytes are compared exactly, including the trailing newline. */
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const { SynthRun, healthyRun, goldenRun } = createReplaySynth(temp);
type SynthRun = InstanceType<typeof SynthRun>;

// V19 Batch 2b: replay-metrics/v2 with the isolated contextPressure section.

const V2_SECTIONS = [...SECTIONS, 'contextPressure'] as const;
const CONTEXT_KEYS = ['maxPromptTokens', 'totalCacheReadTokens', 'callsWithPromptUsage', 'promptUsageUnavailableCalls',
  'minEffectiveMaxTokens', 'maxTokensUnavailableCalls', 'invalidEngineMaxTokensCalls', 'compactionCalls', 'contextPressureEvents'] as const;

const GOLDEN_V1_JSON = fixture('replay-golden-v1.json');

const GOLDEN_V1_MD = fixture('replay-golden-v1.md');

function contextOf(metrics: Record<string, unknown>): Record<string, unknown> | null {
  const value = metrics.contextPressure;
  if (value === null) return null;
  return asRecord(value);
}

interface CallOptions {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number | null;
  promptTokens?: number;
  observedUsage?: unknown;
  promptUsage?: unknown;
  requestMaxTokens?: unknown;
  requestKind?: unknown;
  omit?: readonly string[];
  extra?: Record<string, unknown>;
}

function makeCall(admitNo: number, opts: CallOptions = {}): Record<string, unknown> {
  const input = opts.input ?? 10;
  const cacheRead = opts.cacheRead ?? 0;
  const record: Record<string, unknown> = {
    admitNo, sessionID: 'root', role: 'coordinator', finish: 'stop',
    observedUsage: 'observedUsage' in opts ? opts.observedUsage : { availability: 'reported', input, output: 5, reasoning: 0 },
    promptUsage: 'promptUsage' in opts ? opts.promptUsage : {
      availability: 'reported', promptTokens: opts.promptTokens ?? input + cacheRead, cacheRead,
      cacheWrite: 'cacheWrite' in opts ? opts.cacheWrite : null,
    },
    requestMaxTokens: 'requestMaxTokens' in opts ? opts.requestMaxTokens : {
      availability: 'reported', hostCap: 1000, engineMaxTokens: 1000, effectiveMaxTokens: 1000,
    },
    requestKind: 'requestKind' in opts ? opts.requestKind : 'primary',
    ...(opts.extra ?? {}),
  };
  for (const key of opts.omit ?? []) delete record[key];
  return record;
}

function healthyV2Run(calls: Array<Record<string, unknown>>, options: { thresholds?: boolean; admitted?: number } = {}): SynthRun {
  const r = healthyRun();
  r.modelCalls = calls;
  const state = asRecord(r.state);
  const budget = asRecord(state.budget);
  if (options.thresholds ?? true) {
    budget.contextPressureWarnRatio = 0.75;
    budget.contextPressureMinMaxTokens = 2048;
  }
  state.admittedModelCalls = options.admitted ?? calls.length;
  return r;
}

function appendPressureEvent(r: SynthRun, count = 1): void {
  for (let i = 0; i < count; i += 1) r.log(200 + i, 'context.pressure', 'root', 'coordinator', { promptTokens: 130, note: MARK });
}

describe('V19 replay-metrics/v2: version regression and golden snapshot', () => {
  it('R01: implicit and explicit v1 are byte-identical to the fixed pre-v2 JSON and Markdown golden outputs', () => {
    const dir = goldenRun();
    const implicit = check([dir], ['--replay-metrics']);
    const explicit = check([dir], ['--replay-metrics', '--replay-metrics-version', '1']);
    expect(implicit).toEqual({ status: 0, stdout: GOLDEN_V1_JSON, stderr: '' });
    expect(explicit).toEqual(implicit);
    const mdImplicit = check([dir], ['--replay-metrics'], 'md');
    const mdExplicit = check([dir], ['--replay-metrics', '--replay-metrics-version', '1'], 'md');
    expect(mdImplicit).toEqual({ status: 0, stdout: GOLDEN_V1_MD, stderr: '' });
    expect(mdExplicit).toEqual(mdImplicit);
    for (const base of [[], ['--diagnostics']]) {
      const off = check([dir], base), on = check([dir], [...base, '--replay-metrics']);
      const onExplicit = check([dir], [...base, '--replay-metrics', '--replay-metrics-version', '1']);
      expect([off.status, on.status, onExplicit.status, off.stderr, on.stderr, onExplicit.stderr]).toEqual([0, 0, 0, '', '', '']);
      expect(off.stdout).not.toContain('replayMetrics');
      expect(on.stdout).toBe(onExplicit.stdout);
      const v1 = parseRunReplay(on.stdout);
      expect(v1.schema).toBe('replay-metrics/v1');
      expect(Object.keys(v1)).toEqual(['schema', 'sources', 'quality', ...SECTIONS]);
      expect('contextPressure' in v1).toBe(false);
      const md = check([dir], base, 'md'), mdOn = check([dir], [...base, '--replay-metrics'], 'md');
      const mdExplicitOn = check([dir], [...base, '--replay-metrics', '--replay-metrics-version', '1'], 'md');
      expect([md.status, mdOn.status, mdExplicitOn.status]).toEqual([0, 0, 0]);
      expect(md.stdout).not.toContain('Replay metrics');
      expect(mdOn.stdout).toBe(mdExplicitOn.stdout);
      const v2 = replayV2(dir);
      expect(v2.schema).toBe('replay-metrics/v2');
      expect(Object.keys(v2)).toEqual(['schema', 'sources', 'quality', ...V2_SECTIONS]);
      expect(Object.keys(asRecord(v2.quality))).toEqual([...V2_SECTIONS]);
      expect(v2.sources).toEqual(v1.sources);
      for (const section of SECTIONS) {
        expect(v2[section]).toEqual(v1[section]);
        expect(sectionQuality(v2, section)).toEqual(sectionQuality(v1, section));
      }
    }
  });
});

describe('V19 replay-metrics/v2: contextPressure values and quality', () => {
  it('R02: a complete Batch 2a sample reports all eight sections complete with exact aggregates', () => {
    const calls = [
      makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130, cacheWrite: null,
        requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500 }, requestKind: 'primary' }),
      makeCall(2, { input: 50, cacheRead: 20, promptTokens: 70, cacheWrite: 5,
        requestMaxTokens: { availability: 'host_cap_only', hostCap: 800, engineMaxTokens: null, effectiveMaxTokens: 800 }, requestKind: 'compaction' }),
    ];
    const dir = healthyV2Run(calls, { admitted: 2 }).write('v2-healthy');
    const m = replayV2(dir);
    expect(m.schema).toBe('replay-metrics/v2');
    expect(Object.keys(m)).toEqual(['schema', 'sources', 'quality', ...V2_SECTIONS]);
    expect(Object.keys(asRecord(m.quality))).toEqual([...V2_SECTIONS]);
    expect(m.sources).toEqual({ state: 'ok', completion: 'ok', audit: 'ok', progress: 'ok', modelCalls: 'ok', toolResources: 'ok' });
    for (const section of V2_SECTIONS) expect(sectionQuality(m, section)).toEqual({ status: 'complete', codes: [] });
    expect(contextOf(m)).toEqual({
      maxPromptTokens: 130, totalCacheReadTokens: 50, callsWithPromptUsage: 2, promptUsageUnavailableCalls: 0,
      minEffectiveMaxTokens: 500, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 1, contextPressureEvents: 0,
    });
    expect(Object.keys(contextOf(m) ?? {})).toEqual([...CONTEXT_KEYS]);
    const events = healthyV2Run(calls, { admitted: 2 });
    appendPressureEvent(events, 2);
    expect(contextOf(replayV2(events.write('v2-events')))?.contextPressureEvents).toBe(2);
  });

  it('R03: old pre-V19 runs and an empty model-calls.json are unavailable(field_absent), never partial or zero', () => {
    for (const [name, run] of [['v2-old', healthyRun()], ['v2-empty', healthyRun()]] as const) {
      if (name === 'v2-empty') run.modelCalls = [];
      const dir = run.write(name);
      const v1 = parseRunReplay(check([dir], ['--replay-metrics']).stdout);
      const v2 = replayV2(dir);
      expect(sectionQuality(v2, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['field_absent'] });
      expect(contextOf(v2)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));
      for (const section of SECTIONS) {
        expect(v2[section]).toEqual(v1[section]);
        expect(sectionQuality(v2, section)).toEqual(sectionQuality(v1, section));
      }
    }
  });

  it('R04: a Batch 2a run without pressure thresholds or events is partial(event_absent) with a null event count', () => {
    const calls = [makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130 }), makeCall(2, { input: 50, cacheRead: 20, promptTokens: 70 })];
    const dir = healthyV2Run(calls, { thresholds: false, admitted: 2 }).write('v2-batch2a');
    const m = replayV2(dir);
    expect(sectionQuality(m, 'contextPressure')).toEqual({ status: 'partial', codes: ['event_absent'] });
    expect(contextOf(m)).toEqual({
      maxPromptTokens: 130, totalCacheReadTokens: 50, callsWithPromptUsage: 2, promptUsageUnavailableCalls: 0,
      minEffectiveMaxTokens: 1000, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 0, contextPressureEvents: null,
    });
  });

  it('R05: requestMaxTokens four states, requestKind three states and their aggregate semantics', () => {
    const calls = [
      makeCall(1, { input: 10, requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500 }, requestKind: 'primary' }),
      makeCall(2, { promptUsage: { availability: 'unavailable', promptTokens: null, cacheRead: null, cacheWrite: null },
        requestMaxTokens: { availability: 'host_cap_only', hostCap: 900, engineMaxTokens: null, effectiveMaxTokens: 900 }, requestKind: 'compaction' }),
      makeCall(3, { input: 20, cacheRead: 5, promptTokens: 25,
        requestMaxTokens: { availability: 'invalid_engine_value', hostCap: 800, engineMaxTokens: null, effectiveMaxTokens: 800 }, requestKind: 'unknown' }),
      makeCall(4, { input: 30, requestMaxTokens: { availability: 'unobserved', hostCap: 700, engineMaxTokens: null, effectiveMaxTokens: null }, requestKind: 'primary' }),
    ];
    const m = replayV2(healthyV2Run(calls, { admitted: 4 }).write('v2-states'));
    expect(contextOf(m)).toEqual({
      maxPromptTokens: 30, totalCacheReadTokens: null, callsWithPromptUsage: 3, promptUsageUnavailableCalls: 1,
      minEffectiveMaxTokens: 500, maxTokensUnavailableCalls: 1, invalidEngineMaxTokensCalls: 1,
      compactionCalls: 1, contextPressureEvents: 0,
    });
    expect(sectionQuality(m, 'contextPressure')).toEqual({ status: 'partial', codes: ['field_absent', 'usage_unavailable'] });
    const primary = replayV2(healthyV2Run([makeCall(1)], { admitted: 1 }).write('v2-primary'));
    expect(contextOf(primary)?.compactionCalls).toBe(0);
    expect(sectionQuality(primary, 'contextPressure')).toEqual({ status: 'complete', codes: [] });
    const unknown = replayV2(healthyV2Run([makeCall(1, { requestKind: 'unknown' })], { admitted: 1 }).write('v2-kind-unknown'));
    expect(contextOf(unknown)?.compactionCalls).toBeNull();
    expect(sectionQuality(unknown, 'contextPressure')).toEqual({ status: 'partial', codes: ['field_absent'] });
  });

  it('R06: legal zeros stay zero while unknown empty sets stay null', () => {
    const zero = replayV2(healthyV2Run([makeCall(1, { input: 0, cacheRead: 0 })], { admitted: 1 }).write('v2-zero'));
    expect(contextOf(zero)).toEqual({
      maxPromptTokens: 0, totalCacheReadTokens: 0, callsWithPromptUsage: 1, promptUsageUnavailableCalls: 0,
      minEffectiveMaxTokens: 1000, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 0, contextPressureEvents: 0,
    });
    expect(sectionQuality(zero, 'contextPressure')).toEqual({ status: 'complete', codes: [] });
    const unavailable = { availability: 'unavailable', promptTokens: null, cacheRead: null, cacheWrite: null };
    const none = replayV2(healthyV2Run([makeCall(1, { promptUsage: unavailable }), makeCall(2, { promptUsage: unavailable })], { admitted: 2 }).write('v2-unavailable'));
    expect(contextOf(none)).toEqual({
      maxPromptTokens: null, totalCacheReadTokens: null, callsWithPromptUsage: 0, promptUsageUnavailableCalls: 2,
      minEffectiveMaxTokens: 1000, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 0, contextPressureEvents: 0,
    });
    expect(sectionQuality(none, 'contextPressure')).toEqual({ status: 'partial', codes: ['usage_unavailable'] });
    const empty = replayV2(healthyV2Run([], { admitted: 0 }).write('v2-no-calls'));
    expect(contextOf(empty)).toEqual({
      maxPromptTokens: null, totalCacheReadTokens: null, callsWithPromptUsage: 0, promptUsageUnavailableCalls: 0,
      minEffectiveMaxTokens: null, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 0, contextPressureEvents: 0,
    });
    expect(sectionQuality(empty, 'contextPressure')).toEqual({ status: 'complete', codes: [] });
  });

  it('R07: partial missing fields keep observed maxima and turn zero counts into null', () => {
    const calls = [
      makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130 }),
      { admitNo: 2, sessionID: 'root', role: 'coordinator', finish: 'stop', observedUsage: { availability: 'reported', input: 10, output: 5, reasoning: 0 } },
    ];
    const m = replayV2(healthyV2Run(calls, { admitted: 2 }).write('v2-partial'));
    expect(contextOf(m)).toEqual({
      maxPromptTokens: 130, totalCacheReadTokens: null, callsWithPromptUsage: 1, promptUsageUnavailableCalls: null,
      minEffectiveMaxTokens: 1000, maxTokensUnavailableCalls: null, invalidEngineMaxTokensCalls: null,
      compactionCalls: null, contextPressureEvents: 0,
    });
    expect(sectionQuality(m, 'contextPressure')).toEqual({ status: 'partial', codes: ['field_absent'] });
  });

  it('R08: malformed numbers, enum values, missing inner keys and overflow are reported without crashing', () => {
    const calls = [
      makeCall(1, { promptUsage: { availability: 'unavailable', promptTokens: 5, cacheRead: null, cacheWrite: null } }),
      makeCall(2, { input: 0, cacheRead: 10, promptTokens: 5 }),
      makeCall(3, { promptUsage: { availability: 'reported', promptTokens: 10, cacheRead: 0 } }),
      makeCall(4, { promptUsage: 'not-an-object' }),
      makeCall(5, { input: 10, promptTokens: 10, promptUsage: { availability: 'reported', promptTokens: 10, cacheRead: 0, cacheWrite: null },
        requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 400 } }),
      makeCall(6, { requestMaxTokens: { availability: 'future_state', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500 } }),
      makeCall(7, { requestMaxTokens: { availability: 'unobserved', hostCap: true, engineMaxTokens: null, effectiveMaxTokens: null } }),
      makeCall(8, { omit: ['requestMaxTokens'] }),
      makeCall(9, { requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500 } }),
      makeCall(10, { requestKind: null }),
      makeCall(11, { requestKind: `kind-${MARK}` }),
      makeCall(12, { promptUsage: { availability: 'reported', promptTokens: true, cacheRead: -1, cacheWrite: 1.5 } }),
      makeCall(13, { promptUsage: { availability: 'reported', promptTokens: '10', cacheRead: 0, cacheWrite: null } }),
      makeCall(14, { requestMaxTokens: { availability: 'reported', hostCap: 9007199254740992, engineMaxTokens: 500, effectiveMaxTokens: 500 } }),
    ];
    const dir = healthyV2Run(calls, { admitted: calls.length }).write('v2-invalid');
    const r = check([dir], ['--replay-metrics', '--replay-metrics-version', '2']);
    expect([r.status, r.stderr]).toEqual([0, '']);
    expect(r.stdout).not.toContain(MARK);
    const m = parseRunReplay(r.stdout);
    const q = sectionQuality(m, 'contextPressure');
    expect(q.status).toBe('partial');
    expect(q.codes).toContain('malformed_record');
    expect(contextOf(m)).toMatchObject({ maxPromptTokens: 10, totalCacheReadTokens: null, callsWithPromptUsage: 8, promptUsageUnavailableCalls: null });
    const big = 5000000000000000;
    const overflow = replayV2(healthyV2Run([
      makeCall(1, { input: 10, cacheRead: big, promptTokens: big + 10 }),
      makeCall(2, { input: 10, cacheRead: big, promptTokens: big + 10 }),
    ], { admitted: 2 }).write('v2-overflow'));
    expect(contextOf(overflow)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(overflow)?.maxPromptTokens).toBe(big + 10);
    expect(sectionQuality(overflow, 'contextPressure')).toEqual({ status: 'partial', codes: ['invalid_aggregate'] });
  });

  it('R09: missing, invalid, escaped and forbidden sources keep nulls and never read forbidden links', () => {
    const missing = replayV2(healthyRun().write('v2-missing-calls', ['evidence/model-calls.json']));
    expect(sectionQuality(missing, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['model_calls_missing'] });
    expect(contextOf(missing)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));

    const missingWithBudget = healthyRun();
    const budgetState = asRecord(missingWithBudget.state);
    asRecord(budgetState.budget).contextPressureWarnRatio = 0.75;
    budgetState.admittedModelCalls = 0;
    const budgetDir = missingWithBudget.write('v2-missing-budget', ['evidence/model-calls.json']);
    const withBudget = replayV2(budgetDir);
    expect(sectionQuality(withBudget, 'contextPressure')).toEqual({ status: 'partial', codes: ['model_calls_missing'] });
    expect(contextOf(withBudget)?.contextPressureEvents).toBe(0);

    const missingWithEvent = healthyRun();
    appendPressureEvent(missingWithEvent, 1);
    const eventDir = missingWithEvent.write('v2-missing-event', ['evidence/model-calls.json']);
    const withEvent = replayV2(eventDir);
    expect(sectionQuality(withEvent, 'contextPressure')).toEqual({ status: 'partial', codes: ['model_calls_missing'] });
    expect(contextOf(withEvent)?.contextPressureEvents).toBe(1);

    const auditMissing = replayV2(healthyV2Run([makeCall(1)], { thresholds: false, admitted: 1 }).write('v2-audit-missing', ['evidence/control-audit.json']));
    expect(sectionQuality(auditMissing, 'contextPressure')).toEqual({ status: 'partial', codes: ['audit_missing'] });
    expect(contextOf(auditMissing)?.contextPressureEvents).toBeNull();
    expect(contextOf(auditMissing)?.maxPromptTokens).toBe(10);

    const forbidden = healthyRun().write('v2-forbidden', ['evidence/model-calls.json']);
    mkdirSync(join(forbidden, 'evidence'), { recursive: true });
    writeFileSync(join(forbidden, 'evidence', `messages-${MARK}.json`), '[]');
    symlinkSync(`messages-${MARK}.json`, join(forbidden, 'evidence', 'model-calls.json'));
    const forb = replayV2(forbidden);
    expect(forb.sources).toMatchObject({ modelCalls: 'forbidden' });
    expect(sectionQuality(forb, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['source_forbidden'] });

    const escaped = healthyRun().write('v2-escaped', ['evidence/model-calls.json']);
    const outside = join(temp.tempDir('replay-outside-'), 'calls.json');
    writeFileSync(outside, '[]');
    mkdirSync(join(escaped, 'evidence'), { recursive: true });
    symlinkSync(outside, join(escaped, 'evidence', 'model-calls.json'));
    const esc = replayV2(escaped);
    expect(esc.sources).toMatchObject({ modelCalls: 'escaped' });
    expect(sectionQuality(esc, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['source_escaped'] });

    const auditLink = healthyV2Run([makeCall(1)], { admitted: 1 }).write('v2-audit-link', ['evidence/control-audit.json']);
    mkdirSync(join(auditLink, 'evidence'), { recursive: true });
    writeFileSync(join(auditLink, 'evidence', `messages-audit-${MARK}.json`), '[]');
    symlinkSync(`messages-audit-${MARK}.json`, join(auditLink, 'evidence', 'control-audit.json'));
    const linkedAudit = replayV2(auditLink);
    expect(linkedAudit.sources).toMatchObject({ audit: 'forbidden' });
    expect(sectionQuality(linkedAudit, 'contextPressure')).toEqual({ status: 'partial', codes: ['source_forbidden'] });
    expect(contextOf(linkedAudit)?.contextPressureEvents).toBeNull();
  });

  it('R10: duplicate, conflicting and admission-missing records are deduplicated, dropped or downgraded', () => {
    const duplicate = replayV2(healthyV2Run([makeCall(1, { input: 10, cacheRead: 20, promptTokens: 30 }), makeCall(1, { input: 10, cacheRead: 20, promptTokens: 30 })], { admitted: 1 }).write('v2-dup'));
    expect(contextOf(duplicate)?.totalCacheReadTokens).toBe(20);
    expect(contextOf(duplicate)?.callsWithPromptUsage).toBe(1);
    expect(sectionQuality(duplicate, 'contextPressure').codes).toEqual(['duplicate_record']);

    const conflicting = replayV2(healthyV2Run([
      makeCall(1, { input: 10, cacheRead: 20, promptTokens: 30 }),
      { ...makeCall(2), finish: 'stop' }, { ...makeCall(2), finish: 'length' },
    ], { admitted: 2 }).write('v2-conflict'));
    expect(contextOf(conflicting)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(conflicting)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(conflicting)?.compactionCalls).toBeNull();
    expect(contextOf(conflicting)?.totalCacheReadTokens).toBeNull();
    expect(sectionQuality(conflicting, 'contextPressure').codes).toContain('conflicting_record');

    const allConflict = replayV2(healthyV2Run([
      { ...makeCall(1), finish: 'stop' }, { ...makeCall(1), finish: 'length' },
    ], { thresholds: false, admitted: 1 }).write('v2-all-conflict'));
    expect(sectionQuality(allConflict, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['conflicting_record'] });
    expect(contextOf(allConflict)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));

    const missingAdmission = replayV2(healthyV2Run([makeCall(1)], { admitted: 3 }).write('v2-missing-admission'));
    expect(contextOf(missingAdmission)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(missingAdmission)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(missingAdmission, 'contextPressure').codes).toContain('malformed_record');

    const auditDuplicate = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(auditDuplicate, 1);
    const pressureRow = auditDuplicate.audit.find(row => row.op === 'context.pressure');
    if (!pressureRow) throw new Error('missing synthetic pressure event');
    auditDuplicate.audit.push(structuredClone(pressureRow));
    const dupMetrics = replayV2(auditDuplicate.write('v2-audit-dup'));
    expect(contextOf(dupMetrics)?.contextPressureEvents).toBe(1);
    expect(sectionQuality(dupMetrics, 'contextPressure').codes).toContain('duplicate_event');

    const auditConflict = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(auditConflict, 1);
    const conflictRow = auditConflict.audit.find(row => row.op === 'context.pressure');
    if (!conflictRow) throw new Error('missing synthetic pressure event');
    auditConflict.audit.push({ ...structuredClone(conflictRow), t: conflictRow.t + 1, detail: { promptTokens: 999 } });
    const conflictMetrics = replayV2(auditConflict.write('v2-audit-conflict'));
    expect(contextOf(conflictMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(conflictMetrics, 'contextPressure').codes).toContain('audit_lossy');
  });

  it('R15: every requestMaxTokens state requires all four keys and reported prompt must match observedUsage input', () => {
    const states: Array<[string, Record<string, unknown>]> = [
      ['reported', { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500 }],
      ['host_cap_only', { availability: 'host_cap_only', hostCap: 1000, engineMaxTokens: null, effectiveMaxTokens: 1000 }],
      ['invalid_engine_value', { availability: 'invalid_engine_value', hostCap: 1000, engineMaxTokens: null, effectiveMaxTokens: 1000 }],
      ['unobserved', { availability: 'unobserved', hostCap: null, engineMaxTokens: null, effectiveMaxTokens: null }],
    ];
    const missingKeyCalls: Record<string, unknown>[] = [];
    let admit = 0;
    for (const [, base] of states) {
      for (const key of ['availability', 'hostCap', 'engineMaxTokens', 'effectiveMaxTokens']) {
        admit += 1;
        const broken = { ...base };
        delete broken[key];
        missingKeyCalls.push(makeCall(admit, { requestMaxTokens: broken }));
      }
    }
    const missingKeyMetrics = replayV2(healthyV2Run(missingKeyCalls, { admitted: missingKeyCalls.length }).write('v2-missing-inner'));
    expect(sectionQuality(missingKeyMetrics, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });
    expect(contextOf(missingKeyMetrics)).toMatchObject({
      maxPromptTokens: 10, callsWithPromptUsage: 16, minEffectiveMaxTokens: null, maxTokensUnavailableCalls: null,
      invalidEngineMaxTokensCalls: null, compactionCalls: 0,
    });

    const mismatchCalls = [
      makeCall(1, { observedUsage: { availability: 'reported', input: 99, output: 5, reasoning: 0 } }),
      makeCall(2, { observedUsage: { availability: 'unavailable', input: null, output: null, reasoning: null } }),
      makeCall(3, { omit: ['observedUsage'] }),
      makeCall(4, { observedUsage: { availability: 'reported', input: '10', output: 5, reasoning: 0 } }),
    ];
    const mismatch = replayV2(healthyV2Run(mismatchCalls, { admitted: mismatchCalls.length }).write('v2-observed-mismatch'));
    expect(sectionQuality(mismatch, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });
    expect(contextOf(mismatch)).toMatchObject({ maxPromptTokens: null, totalCacheReadTokens: null, callsWithPromptUsage: null, promptUsageUnavailableCalls: null });

    const mixedKind = replayV2(healthyV2Run([
      makeCall(1, { requestKind: [] }), makeCall(2, { requestKind: 'compaction' }), makeCall(3, { requestKind: 'unknown' }),
    ], { admitted: 3 }).write('v2-kind-mixed'));
    expect(contextOf(mixedKind)?.compactionCalls).toBe(1);
    expect(sectionQuality(mixedKind, 'contextPressure')).toEqual({ status: 'partial', codes: ['field_absent', 'malformed_record'] });
  });

  describe('R16: unverifiable audit/progress streams and admission coverage never confirm zero events or zero calls', () => {
    type ContextKey = typeof CONTEXT_KEYS[number];
    interface R16Expectation {
      /** Fields that must be null. */
      isNull?: readonly ContextKey[];
      /** Fields that must still hold the observed number. */
      is?: Partial<Record<ContextKey, number>>;
      match?: Partial<Record<ContextKey, number | null>>;
      allNull?: boolean;
      /** Codes that must each be present. */
      codes?: readonly string[];
      codesInclude?: readonly string[];
      quality?: { status: string; codes: string[] };
      status?: string;
    }

    const HUGE = 9007199254740991;
    const AUDIT_FILE = 'evidence/control-audit.json';
    const EVENTS: ContextKey[] = ['contextPressureEvents'];
    const CALL_ZEROES: ContextKey[] = ['contextPressureEvents', 'totalCacheReadTokens', 'promptUsageUnavailableCalls', 'compactionCalls'];

    const one = () => healthyV2Run([makeCall(1)], { admitted: 1 });
    const cached = () => healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    const written = (r: SynthRun, name: string, omit: string[] = []) => r.write(name, omit);
    const logCall = (r: SynthRun, admitNo = 1, t = 120) => r.log(t, 'model.call', 'root', 'coordinator', { admitNo });
    const logged = (r: SynthRun, ...admitNos: number[]) => {
      admitNos.forEach((admitNo, i) => logCall(r, admitNo, 120 + i));
      return r;
    };
    const nextSeq = (rows: Array<Record<string, unknown>>) => Math.max(...rows.map(row => Number(row.seq))) + 1;
    const callRow = (r: SynthRun) => {
      const row = r.progress.find(entry => entry.op === 'model.call');
      if (!row) throw new Error('missing progress model.call');
      return row;
    };
    /** A raw progress `model.call` row; an undefined `seq` or `at` leaves the field out. */
    const progressCall = (r: SynthRun, admitNo: number, { seq, at, elapsedMs = 121 }: { seq?: number; at?: number; elapsedMs?: number } = {}): Record<string, unknown> => ({
      v: 1, ...(seq === undefined ? {} : { seq }), ...(at === undefined ? {} : { at }), elapsedMs, runId: r.state.runId,
      sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo },
    });
    /** A raw audit `model.call` row; an undefined `seq` leaves the field out. */
    const auditCall = (admitNo: number, seq: number | undefined, t = 121): Record<string, unknown> => ({
      ...(seq === undefined ? {} : { seq }), t, at: 1000 + t, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo },
    });

    const cases: Array<R16Expectation & { name: string; dir: () => string }> = [
      { name: 'empty-audit', isNull: EVENTS, dir: () => {
        const r = one(); r.audit = []; r.progress = [];
        return written(r, 'v2-empty-audit');
      } },
      { name: 'empty-progress', isNull: EVENTS, dir: () => {
        const r = one(); r.progress = [];
        return written(r, 'v2-empty-progress');
      } },
      { name: 'foreign-progress', isNull: EVENTS, dir: () => {
        const r = one(); r.progress = r.progress.map(row => ({ ...row, runId: 'other-run' }));
        return written(r, 'v2-foreign-progress');
      } },
      { name: 'missing-runid', isNull: EVENTS, dir: () => {
        const r = one(); delete (r.state as Record<string, unknown>).runId;
        return written(r, 'v2-missing-runid');
      } },
      { name: 'join-mismatch', isNull: EVENTS, dir: () => {
        const r = one(); r.audit.push(auditCall(1, 999, 999));
        return written(r, 'v2-join-mismatch');
      } },
      { name: 'empty-positive-admission', isNull: EVENTS, codes: ['malformed_record'], match: {
        maxPromptTokens: null, totalCacheReadTokens: null, callsWithPromptUsage: null, promptUsageUnavailableCalls: null,
        minEffectiveMaxTokens: null, maxTokensUnavailableCalls: null, invalidEngineMaxTokensCalls: null, compactionCalls: null,
      }, dir: () => written(healthyV2Run([], { admitted: 2 }), 'v2-empty-positive-admission') },
      { name: 'empty-audit-admission', isNull: ['contextPressureEvents', 'callsWithPromptUsage'], codes: ['malformed_record'],
        dir: () => written(logged(healthyV2Run([], { admitted: 0 }), 1), 'v2-empty-audit-admission') },
      { name: 'partial-audit-admissions', isNull: ['contextPressureEvents', 'totalCacheReadTokens'], is: { callsWithPromptUsage: 2 }, codes: ['malformed_record'],
        dir: () => written(logged(healthyV2Run([makeCall(1), makeCall(2)], { admitted: 2 }), 1), 'v2-partial-audit-admissions') },
      { name: 'progress-missing-admit', isNull: EVENTS, codes: ['malformed_record'], dir: () => {
        const r = logged(one(), 1);
        callRow(r).facts = {};
        return written(r, 'v2-progress-missing-admit');
      } },
      { name: 'session-mismatch', isNull: EVENTS, codes: ['malformed_record'],
        dir: () => written(logged(healthyV2Run([makeCall(1, { extra: { sessionID: 'other-session' } })], { admitted: 1 }), 1), 'v2-session-mismatch') },
      { name: 'audit-gap-vs-calls', isNull: EVENTS, codes: ['malformed_record'],
        dir: () => written(logged(healthyV2Run([makeCall(1), makeCall(2), makeCall(3)], { admitted: 3 }), 1, 3), 'v2-audit-gap-vs-calls') },
      { name: 'huge-state', isNull: EVENTS, codes: ['malformed_record'], dir: () => {
        const r = one(); r.state.admittedModelCalls = HUGE;
        return written(r, 'v2-huge-state');
      } },
      { name: 'huge-call', isNull: EVENTS, codes: ['malformed_record'],
        dir: () => written(healthyV2Run([makeCall(HUGE)], { admitted: 1 }), 'v2-huge-call') },
      { name: 'huge-audit', isNull: EVENTS, codes: ['malformed_record'], dir: () => written(logged(one(), HUGE), 'v2-huge-audit') },
      // Normalized lossy model-calls records must prevent confirming zero events.
      { name: 'dropped-conflict', isNull: ['contextPressureEvents', 'totalCacheReadTokens'], is: { callsWithPromptUsage: 1 }, codes: ['conflicting_record'],
        dir: () => written(logged(healthyV2Run([makeCall(1), makeCall(2), { ...makeCall(2), finish: 'length' }], { admitted: 1 }), 1), 'v2-dropped-conflict') },
      { name: 'dropped-malformed', isNull: ['contextPressureEvents', 'totalCacheReadTokens', 'promptUsageUnavailableCalls'], codes: ['malformed_record'],
        dir: () => written(logged(healthyV2Run([makeCall(1), makeCall(0)], { admitted: 1 }), 1), 'v2-dropped-malformed') },
      { name: 'all-malformed', isNull: EVENTS, quality: { status: 'unavailable', codes: ['malformed_record'] },
        dir: () => written(healthyV2Run([makeCall(-1)], { admitted: 0 }), 'v2-all-malformed') },
      // Identity conflicts removed by stream binding and progress-only admissions still invalidate call-side zero counts.
      { name: 'progress-session', isNull: CALL_ZEROES, is: { callsWithPromptUsage: 1 }, codes: ['malformed_record'], dir: () => {
        const r = logged(cached(), 1);
        callRow(r).sessionId = 'other-session';
        return written(r, 'v2-progress-session');
      } },
      { name: 'progress-role', isNull: ['contextPressureEvents', 'totalCacheReadTokens'], codes: ['malformed_record'], dir: () => {
        const r = logged(cached(), 1);
        callRow(r).role = 'other-role';
        return written(r, 'v2-progress-role');
      } },
      { name: 'progress-extra-admission', isNull: ['contextPressureEvents', 'totalCacheReadTokens', 'promptUsageUnavailableCalls'], is: { callsWithPromptUsage: 1 }, codes: ['malformed_record'], dir: () => {
        const r = logged(cached(), 1);
        r.progress.push(progressCall(r, 2, { seq: nextSeq(r.progress), at: 1000 + 121 }));
        return written(r, 'v2-progress-extra-admission');
      } },
      ...(['missing', true] as const).map(admittedValue => ({
        name: `audit-admission-${String(admittedValue)}`, quality: { status: 'partial', codes: ['malformed_record'] }, allNull: true, dir: () => {
          const r = logged(healthyV2Run([], { admitted: 0 }), 1);
          if (admittedValue === 'missing') delete (r.state as Record<string, unknown>).admittedModelCalls;
          else (r.state as Record<string, unknown>).admittedModelCalls = true;
          return written(r, `v2-audit-admission-${String(admittedValue)}`);
        },
      })),
      // Missing seq must not fail the whole builder; positive events stay observable.
      { name: 'missing-audit-seq', is: { contextPressureEvents: 1 }, status: 'partial', codes: ['malformed_record'], dir: () => {
        const r = one(); appendPressureEvent(r, 1);
        r.audit.push(auditCall(1, undefined, 140));
        return written(r, 'v2-missing-audit-seq');
      } },
      { name: 'missing-progress-seq', is: { contextPressureEvents: 1 }, status: 'partial', codes: ['malformed_record'], dir: () => {
        const r = one(); appendPressureEvent(r, 1);
        r.progress.push(progressCall(r, 1, { elapsedMs: 140 }));
        return written(r, 'v2-missing-progress-seq');
      } },
      // Same-seq conflicting admissions on one or both sides invalidate call-side zero counts.
      { name: 'same-seq-progress', isNull: CALL_ZEROES, is: { callsWithPromptUsage: 1 }, codes: ['malformed_record'], dir: () => {
        const r = logged(cached(), 1);
        const seq = nextSeq(r.progress);
        r.progress.push(progressCall(r, 2, { seq }), progressCall(r, 3, { seq }));
        return written(r, 'v2-same-seq-progress');
      } },
      { name: 'same-seq-audit', isNull: ['contextPressureEvents', 'totalCacheReadTokens', 'promptUsageUnavailableCalls'], codes: ['malformed_record'], dir: () => {
        const r = logged(cached(), 1);
        const seq = nextSeq(r.audit);
        r.audit.push(auditCall(2, seq), auditCall(3, seq));
        return written(r, 'v2-same-seq-audit');
      } },
      // Legal root.continuation reuse of the last seq is excluded, not an admission conflict.
      { name: 'root-continuation', quality: { status: 'complete', codes: [] },
        match: { contextPressureEvents: 0, totalCacheReadTokens: 2, callsWithPromptUsage: 1, compactionCalls: 0 }, dir: () => {
          const r = cached();
          const callSeq = logCall(r);
          r.progress.push({ v: 1, seq: callSeq, elapsedMs: 121, runId: r.state.runId, sessionId: 'root',
            role: 'coordinator', op: 'root.continuation', status: 'observed', facts: {} });
          return written(r, 'v2-root-continuation');
        } },
      // Empty calls plus progress-only admission with state 0/missing/true.
      ...(['zero', 'missing', true] as const).map(admittedValue => ({
        name: `progress-only-admission-${String(admittedValue)}`, status: 'partial', codes: ['malformed_record'], allNull: true, dir: () => {
          const r = healthyV2Run([], { admitted: 0 });
          const seq = r.log(120, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' }) + 1;
          r.progress.push(progressCall(r, 1, { seq }));
          if (admittedValue === 'missing') delete (r.state as Record<string, unknown>).admittedModelCalls;
          else if (admittedValue === true) (r.state as Record<string, unknown>).admittedModelCalls = true;
          return written(r, `v2-progress-only-admission-${String(admittedValue)}`);
        },
      })),
      // An invalid progress admission status (e.g. failed) must not be treated as a valid observed admission.
      { name: 'bad-progress-status', isNull: ['contextPressureEvents', 'totalCacheReadTokens', 'promptUsageUnavailableCalls'], codes: ['malformed_record'], dir: () => {
        const r = logged(cached(), 1);
        callRow(r).status = 'failed';
        return written(r, 'v2-bad-progress-status');
      } },
      // Audit missing must not disable progress-side admission anomaly detection.
      ...(['same-seq', 'missing-seq', 'duplicate-seq'] as const).map(anomaly => ({
        name: `audit-missing-${anomaly}`, isNull: CALL_ZEROES, is: { callsWithPromptUsage: 1 }, codesInclude: ['audit_missing', 'malformed_record'], dir: () => {
          const r = logged(cached(), 1);
          const seq = nextSeq(r.progress);
          if (anomaly === 'same-seq') r.progress.push(progressCall(r, 2, { seq }), progressCall(r, 3, { seq }));
          else if (anomaly === 'missing-seq') r.progress.push(progressCall(r, 2));
          else r.progress.push(progressCall(r, 1, { seq }));
          return written(r, `v2-audit-missing-${anomaly}`, [AUDIT_FILE]);
        },
      })),
      // An admission candidate missing required event fields is an admission coverage defect, not silently ignored.
      ...([
        ['audit', 't'], ['audit', 'sessionID'],
        ['progress', 'elapsedMs'], ['progress', 'sessionId'], ['progress', 'status'],
      ] as const).map(([source, field]) => ({
        name: `missing-field-${source}-${field}`, isNull: CALL_ZEROES, is: { callsWithPromptUsage: 1 }, codes: ['malformed_record'], dir: () => {
          const r = logged(cached(), 1);
          const seq = nextSeq(r.audit);
          const row = source === 'audit' ? auditCall(2, seq) : progressCall(r, 2, { seq, at: 1121 });
          delete row[field];
          (source === 'audit' ? r.audit : r.progress).push(row);
          return written(r, `v2-missing-field-${source}-${field}`);
        },
      })),
      // Empty calls with audit missing and a progress admission conflict must stay partial, not unavailable(field_absent).
      { name: 'empty-audit-missing-progress-conflict', status: 'partial', codesInclude: ['audit_missing', 'malformed_record'], allNull: true, dir: () => {
        const r = healthyV2Run([], { admitted: 0 });
        const seq = nextSeq(r.audit);
        r.progress.push(progressCall(r, 2, { seq }), progressCall(r, 3, { seq }));
        return written(r, 'v2-empty-audit-missing-progress-conflict', [AUDIT_FILE]);
      } },
      // Same-seq malformed non-admission variants must still participate in canonical conflict comparison.
      { name: 'same-seq-denied-complete', isNull: CALL_ZEROES, is: { callsWithPromptUsage: 1 }, codes: ['malformed_record'], dir: () => {
        const r = cached();
        const seq = logCall(r);
        r.progress.push({ ...progressCall(r, 1, { seq }), status: 'denied' });
        return written(r, 'v2-same-seq-denied-complete');
      } },
      ...([
        ['denied-malformed-no-audit', true, false],
        ['denied-malformed-audit', false, false],
        ['denied-malformed-reverse', false, true],
      ] as const).map(([variantName, omitAudit, reverse]) => ({
        name: `same-seq-${variantName}`, isNull: CALL_ZEROES, is: { callsWithPromptUsage: 1 },
        codes: omitAudit ? ['malformed_record', 'audit_missing'] : ['malformed_record'], dir: () => {
          const r = cached();
          const seq = logCall(r);
          const deniedRow = { v: 1, seq, runId: r.state.runId, sessionId: 'root', role: 'coordinator',
            op: 'model.call', status: 'denied', facts: { admitNo: 1 } };
          if (reverse) r.progress.unshift(deniedRow);
          else r.progress.push(deniedRow);
          return written(r, `v2-same-seq-${variantName}`, omitAudit ? [AUDIT_FILE] : []);
        },
      })),
      { name: 'same-seq-audit-denied-malformed', isNull: CALL_ZEROES, codes: ['malformed_record'], dir: () => {
        const r = cached();
        const seq = logCall(r);
        r.audit.push({ seq, at: 1121, sessionID: 'root', op: 'model.call', allow: false, role: 'coordinator', detail: { admitNo: 1 } });
        return written(r, 'v2-same-seq-audit-denied-malformed');
      } },
      { name: 'audit-non-array', isNull: EVENTS, codesInclude: ['source_invalid', 'malformed_record'], dir: () => {
        const r = cached();
        const seq = logCall(r);
        const dir = written(r, 'v2-audit-non-array');
        writeFileSync(join(dir, AUDIT_FILE), '{}');
        r.progress.push(progressCall(r, 2, { seq: seq + 1 }), progressCall(r, 3, { seq: seq + 1 }));
        writeFileSync(join(dir, 'progress.jsonl'), r.progress.map(row => `${JSON.stringify(row)}\n`).join(''));
        return dir;
      } },
      { name: 'admission-gap', isNull: ['promptUsageUnavailableCalls'], codes: ['malformed_record'],
        dir: () => written(logged(healthyV2Run([makeCall(1), makeCall(3)], { admitted: 2 }), 1, 3), 'v2-admission-gap') },
      { name: 'duplicate-admission', isNull: EVENTS, codes: ['malformed_record'], dir: () => written(logged(one(), 1, 1), 'v2-duplicate-admission') },
      { name: 'cross-source-admission', isNull: ['contextPressureEvents', 'promptUsageUnavailableCalls', 'compactionCalls'], is: { callsWithPromptUsage: 1 }, codes: ['malformed_record'], dir: () => {
        const r = logged(one(), 1);
        const row = callRow(r);
        row.facts = { ...asRecord(row.facts), admitNo: 2 };
        return written(r, 'v2-cross-source-admission');
      } },
    ];

    it.each(cases)('$name', ({ dir, isNull = [], is = {}, match, allNull, codes = [], codesInclude, quality, status }) => {
      const metrics = replayV2(dir());
      const context = contextOf(metrics);
      for (const key of isNull) expect(context?.[key], key).toBeNull();
      for (const [key, value] of Object.entries(is)) expect(context?.[key], key).toBe(value);
      if (match) expect(context).toMatchObject(match);
      if (allNull) expect(context).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));
      if (quality) expect(sectionQuality(metrics, 'contextPressure')).toEqual(quality);
      if (status) expect(sectionQuality(metrics, 'contextPressure').status).toBe(status);
      for (const code of codes) expect(sectionQuality(metrics, 'contextPressure').codes).toContain(code);
      if (codesInclude) expect(sectionQuality(metrics, 'contextPressure').codes).toEqual(expect.arrayContaining([...codesInclude]));
    });
  });

  it('R17: malformed budget containers and invalid thresholds stay malformed even without an audit source', () => {
    const listBudget = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(listBudget, 1);
    listBudget.state.budget = [];
    const listMetrics = replayV2(listBudget.write('v2-budget-list'));
    expect(contextOf(listMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(listMetrics, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });

    const nullBudget = healthyV2Run([makeCall(1)], { admitted: 1 });
    nullBudget.state.budget = null;
    const nullMetrics = replayV2(nullBudget.write('v2-budget-null'));
    expect(contextOf(nullMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(nullMetrics, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });

    const badThresholdNoAudit = healthyV2Run([makeCall(1)], { admitted: 1, thresholds: false });
    asRecord(badThresholdNoAudit.state.budget).contextPressureWarnRatio = 0.5;
    const noAudit = replayV2(badThresholdNoAudit.write('v2-bad-threshold-no-audit', ['evidence/control-audit.json']));
    expect(contextOf(noAudit)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(noAudit, 'contextPressure').codes).toEqual(expect.arrayContaining(['audit_missing', 'malformed_record']));
  });
});

describe('V19 replay-metrics/v2: isolation, privacy, rendering and CLI versions', () => {
  it('R11: a throwing contextPressure builder is isolated, restored and leaks no exception text', () => {
    const dir = healthyV2Run([makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130 })], { admitted: 1 }).write('v2-isolation');
    const python = `import importlib.util, json, sys
from pathlib import Path
script, run_dir, mark = sys.argv[1:4]
spec = importlib.util.spec_from_file_location("pfv", script)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
original = mod.REPLAY_BUILDERS_V2["contextPressure"]
def exploding(_ctx, _q):
    raise RuntimeError(mark)
try:
    mod.REPLAY_BUILDERS_V2["contextPressure"] = exploding
    snap = mod.RunSnapshot(Path(run_dir).resolve(), True)
    failed = mod.replay_metrics(snap, 2)
finally:
    mod.REPLAY_BUILDERS_V2["contextPressure"] = original
normal_v1 = mod.analyze_run(Path(run_dir), False, True, 1)["replayMetrics"]
normal_v2 = mod.analyze_run(Path(run_dir), False, True, 2)["replayMetrics"]
sys.stdout.write(json.dumps({"failed": failed, "md": "\\n".join(mod.render_replay(1, failed)), "normal_v1": normal_v1, "normal_v2": normal_v2}))`;
    const result = spawnSync('python3', ['-B', '-I', '-c', python, SCRIPT, dir, MARK], { encoding: 'utf8' });
    expect([result.status, result.stderr]).toEqual([0, '']);
    expect(result.stdout).not.toContain(MARK);
    const parsed = asRecord(JSON.parse(result.stdout));
    const failed = asRecord(parsed.failed);
    const normalV1 = asRecord(parsed.normal_v1);
    const normalV2 = asRecord(parsed.normal_v2);
    expect(failed.contextPressure).toBeNull();
    expect(sectionQuality(failed, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['replay_failed'] });
    for (const section of SECTIONS) {
      expect(failed[section]).toEqual(normalV1[section]);
      expect(sectionQuality(failed, section)).toEqual(sectionQuality(normalV1, section));
    }
    const md = String(parsed.md);
    expect(md).toContain('### Replay metrics: run #1');
    expect(md).toContain('| contextPressure | unavailable | replay_failed |');
    expect(md).not.toContain('| contextPressure.');
    expect(md).not.toContain(MARK);
    expect(md).not.toContain('Traceback');
    expect(normalV2.schema).toBe('replay-metrics/v2');
    expect(contextOf(normalV2)?.contextPressureEvents).toBe(0);
  });

  it('R12: planted free text in every contextPressure data position never reaches JSON or Markdown', () => {
    const r = healthyV2Run([makeCall(1, {
      promptUsage: { availability: 'reported', promptTokens: 30, cacheRead: 20, cacheWrite: null, [`extra-${MARK}`]: MARK },
      requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500, [`extra-${MARK}`]: MARK },
      requestKind: `kind-${MARK}`,
      extra: { [`unknown-${MARK}`]: MARK },
    })], { admitted: 1 });
    appendPressureEvent(r, 1);
    const dir = r.write('v2-privacy');
    for (const format of ['json', 'md'] as const) {
      const out = check([dir], ['--replay-metrics', '--replay-metrics-version', '2'], format);
      expect([out.status, out.stderr]).toEqual([0, '']);
      expect(out.stdout).not.toContain(MARK);
      expect(out.stdout).not.toContain('Traceback');
    }
  });

  it('R13: Markdown v2 renders contextPressure quality and metric rows, and a null section still renders', () => {
    const dir = healthyV2Run([makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130 })], { admitted: 1 }).write('v2-markdown');
    const md = check([dir], ['--replay-metrics', '--replay-metrics-version', '2'], 'md');
    expect([md.status, md.stderr]).toEqual([0, '']);
    expect(md.stdout).toContain('### Replay metrics: run #1');
    expect(md.stdout).toContain('| contextPressure | complete | - |');
    expect(md.stdout).toContain('| contextPressure.maxPromptTokens | 130 |');
    expect(md.stdout).toContain('| contextPressure.contextPressureEvents | 0 |');
    expect(md.stdout).not.toContain(MARK);
  });

  it('R14: replay version CLI combinations fail with exit code 2 and empty stdout', () => {
    const dir = healthyRun().write('v2-cli');
    for (const flags of [
      ['--replay-metrics-version', '2'], ['--replay-metrics-version', '1'],
      ...['3', '0', '-1', '01', '2.0', 'abc', 'v2'].map(value => ['--replay-metrics', '--replay-metrics-version', value]),
    ]) {
      const r = check([dir], flags);
      expect([r.status, r.stdout, r.stderr.length > 0], JSON.stringify(flags)).toEqual([2, '', true]);
    }
  });
});
