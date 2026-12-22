import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { MARK, SCRIPT, SECTIONS, asRecord, check, createReplaySynth, parseRunReplay, replayV2, sectionQuality } from './helpers/replay-synth.js';

// `post-fix-verify.py check --replay-metrics --replay-metrics-version 2` over synthetic run directories (helpers/replay-synth).
// Every id, role, reason, ref and name below is fictional; no model, no container, no network.
const temp = useTempCleanup();
const { SynthRun, healthyRun, goldenRun } = createReplaySynth(temp);
type SynthRun = InstanceType<typeof SynthRun>;

// V19 Batch 2b: replay-metrics/v2 with the isolated contextPressure section.

const V2_SECTIONS = [...SECTIONS, 'contextPressure'] as const;
const CONTEXT_KEYS = ['maxPromptTokens', 'totalCacheReadTokens', 'callsWithPromptUsage', 'promptUsageUnavailableCalls',
  'minEffectiveMaxTokens', 'maxTokensUnavailableCalls', 'invalidEngineMaxTokensCalls', 'compactionCalls', 'contextPressureEvents'] as const;

const GOLDEN_V1_JSON = `{
  "runs": [
    {
      "run": "golden-run",
      "hasAudit": true,
      "hasProgress": true,
      "solved": false,
      "submissions": 0,
      "status": "completed",
      "stopReason": "completed",
      "usage": {
        "availability": "reported",
        "observableTokens": 16,
        "lowerBound": false
      },
      "revision": {
        "commit": null,
        "productDirty": null,
        "configSha256": null
      },
      "critic": {
        "notes": 0,
        "views": 0,
        "viewsGt8k": 0,
        "maxChars": 0,
        "truncatedViews": 0,
        "firstTruncatedSeq": null,
        "shortRowViews": 0,
        "skipReviewFlagged": 0
      },
      "closures": {
        "total": 0,
        "byReason": {},
        "anomalyZeroCritic": false
      },
      "dispatches": {
        "domain-solver": 0,
        "recovery-critic": 0,
        "engineer": 0,
        "verifier": 0
      },
      "skillDelivery": {
        "refsDeliveredEvents": 0,
        "undeliveredHints": 0
      },
      "testedNonExec": {
        "events": 0,
        "testedPremiseEntries": 0,
        "distinctEntryIds": 0,
        "terminalUnsupersededIds": 0,
        "firstSeq": null
      },
      "tools": {
        "reconNoteDenied": 0,
        "httpBatchOk": 0,
        "httpBatchDenied": 0,
        "callbackCreateOk": 0,
        "callbackCreateDenied": 0
      },
      "denialsByReason": {},
      "transport": {
        "heartbeatEvents": 0,
        "rpcErrorCount": 0,
        "firstRpcErrorSeq": null
      },
      "replayMetrics": {
        "schema": "replay-metrics/v1",
        "sources": {
          "state": "ok",
          "completion": "ok",
          "audit": "ok",
          "progress": "ok",
          "modelCalls": "ok",
          "toolResources": "ok"
        },
        "quality": {
          "truncation": {
            "status": "complete",
            "codes": []
          },
          "jobBurn": {
            "status": "complete",
            "codes": []
          },
          "evidenceReadability": {
            "status": "complete",
            "codes": []
          },
          "scopeAndProvenance": {
            "status": "complete",
            "codes": []
          },
          "postCriticWrites": {
            "status": "complete",
            "codes": []
          },
          "stopReadiness": {
            "status": "complete",
            "codes": []
          },
          "knowledgeFunnel": {
            "status": "complete",
            "codes": []
          }
        },
        "truncation": {
          "totalCalls": 1,
          "lengthCalls": 0,
          "emptyOutputLengthCalls": 0,
          "byRole": {
            "coordinator": {
              "total": 1,
              "length": 0
            }
          },
          "emptyChildCompletions": 0
        },
        "jobBurn": {
          "admitted": 1,
          "maxToolJobs": 2,
          "exhaustedAtElapsedMs": null,
          "maxSingleExecutionShare": 1.0,
          "postExhaustionHttpCalls": 0
        },
        "evidenceReadability": {
          "criticArtifactSourceDenials": 0,
          "criticLaterRecoveredReads": 0,
          "workspacePathDenials": 0,
          "beforeExecuteMismatches": 0
        },
        "scopeAndProvenance": {
          "refutationsMissingScope": 0,
          "testedNonExecEntries": 0,
          "supportedHypothesesFileOnly": 0,
          "openHypothesesWithoutTest": 0,
          "staticAnalystZeroRefCaps": 0
        },
        "postCriticWrites": {
          "lastCriticSeqCount": 0,
          "postCriticEntryIds": 0,
          "postCriticClosedQuestionIds": 0,
          "skipReviewUsedWithActiveChannels": false
        },
        "stopReadiness": {
          "status": "ready",
          "stopReason": "completed",
          "remainingMsAtStop": 60000,
          "observableTokensUsed": 16,
          "maxObservableTokens": 1000,
          "zeroCandidateEarlyStop": true,
          "activeChannelsAtStop": false,
          "blockers": {}
        },
        "knowledgeFunnel": {
          "installedRefs": 2,
          "suggested": 1,
          "delivered": 1,
          "read": 1,
          "suggestedDelivered": 1,
          "suggestedRead": 1,
          "rates": {
            "delivery": 0.5,
            "read": 1
          },
          "postDeliveryEvents": {
            "newToolFamilies": 0,
            "workbookEntries": 1,
            "hypothesesWithTest": 0
          },
          "appliedProxyObserved": false
        }
      }
    }
  ]
}
`;

const GOLDEN_V1_MD = `| Run | Solved | Status / Stop | Usage | Commit | Critic (notes / views / >8K / trunc) | Closures (zero-Critic?) | Solver disp | Refs deliv | P6 tested_non_exec (non-exec / terminal / denom / first seq) | recon.note denied | http.batch (ok/deny) | cb.create (ok/deny) | Denials (by tool:reason) |
| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: | --- | --- | --- |
| golden-run | unsolved | completed / completed | 16 | unknown | 0 / 0 / 0 / 0 | 0 | 0 | 0 | 0 / 0 / 0 | 0 | 0/0 | 0/0 | - |

### Replay metrics: run #1

| Source | Status |
| --- | --- |
| state | ok |
| completion | ok |
| audit | ok |
| progress | ok |
| modelCalls | ok |
| toolResources | ok |

| Section | Quality | Codes |
| --- | --- | --- |
| truncation | complete | - |
| jobBurn | complete | - |
| evidenceReadability | complete | - |
| scopeAndProvenance | complete | - |
| postCriticWrites | complete | - |
| stopReadiness | complete | - |
| knowledgeFunnel | complete | - |

| Metric | Value |
| --- | --- |
| truncation.totalCalls | 1 |
| truncation.lengthCalls | 0 |
| truncation.emptyOutputLengthCalls | 0 |
| truncation.byRole.coordinator.total | 1 |
| truncation.byRole.coordinator.length | 0 |
| truncation.emptyChildCompletions | 0 |
| jobBurn.admitted | 1 |
| jobBurn.maxToolJobs | 2 |
| jobBurn.exhaustedAtElapsedMs | n/a |
| jobBurn.maxSingleExecutionShare | 1 |
| jobBurn.postExhaustionHttpCalls | 0 |
| evidenceReadability.criticArtifactSourceDenials | 0 |
| evidenceReadability.criticLaterRecoveredReads | 0 |
| evidenceReadability.workspacePathDenials | 0 |
| evidenceReadability.beforeExecuteMismatches | 0 |
| scopeAndProvenance.refutationsMissingScope | 0 |
| scopeAndProvenance.testedNonExecEntries | 0 |
| scopeAndProvenance.supportedHypothesesFileOnly | 0 |
| scopeAndProvenance.openHypothesesWithoutTest | 0 |
| scopeAndProvenance.staticAnalystZeroRefCaps | 0 |
| postCriticWrites.lastCriticSeqCount | 0 |
| postCriticWrites.postCriticEntryIds | 0 |
| postCriticWrites.postCriticClosedQuestionIds | 0 |
| postCriticWrites.skipReviewUsedWithActiveChannels | no |
| stopReadiness.status | ready |
| stopReadiness.stopReason | completed |
| stopReadiness.remainingMsAtStop | 60000 |
| stopReadiness.observableTokensUsed | 16 |
| stopReadiness.maxObservableTokens | 1000 |
| stopReadiness.zeroCandidateEarlyStop | yes |
| stopReadiness.activeChannelsAtStop | no |
| knowledgeFunnel.installedRefs | 2 |
| knowledgeFunnel.suggested | 1 |
| knowledgeFunnel.delivered | 1 |
| knowledgeFunnel.read | 1 |
| knowledgeFunnel.suggestedDelivered | 1 |
| knowledgeFunnel.suggestedRead | 1 |
| knowledgeFunnel.rates.delivery | 0.5 |
| knowledgeFunnel.rates.read | 1 |
| knowledgeFunnel.postDeliveryEvents.newToolFamilies | 0 |
| knowledgeFunnel.postDeliveryEvents.workbookEntries | 1 |
| knowledgeFunnel.postDeliveryEvents.hypothesesWithTest | 0 |
| knowledgeFunnel.appliedProxyObserved | no |
`;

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

  it('R16: unverifiable audit/progress streams and admission coverage never confirm zero events or zero calls', () => {
    const emptyAudit = healthyV2Run([makeCall(1)], { admitted: 1 });
    emptyAudit.audit = [];
    emptyAudit.progress = [];
    expect(contextOf(replayV2(emptyAudit.write('v2-empty-audit')))?.contextPressureEvents).toBeNull();

    const emptyProgress = healthyV2Run([makeCall(1)], { admitted: 1 });
    emptyProgress.progress = [];
    expect(contextOf(replayV2(emptyProgress.write('v2-empty-progress')))?.contextPressureEvents).toBeNull();

    const foreignProgress = healthyV2Run([makeCall(1)], { admitted: 1 });
    foreignProgress.progress = foreignProgress.progress.map(row => ({ ...row, runId: 'other-run' }));
    expect(contextOf(replayV2(foreignProgress.write('v2-foreign-progress')))?.contextPressureEvents).toBeNull();

    const missingRunId = healthyV2Run([makeCall(1)], { admitted: 1 });
    delete (missingRunId.state as Record<string, unknown>).runId;
    expect(contextOf(replayV2(missingRunId.write('v2-missing-runid')))?.contextPressureEvents).toBeNull();

    const joinMismatch = healthyV2Run([makeCall(1)], { admitted: 1 });
    joinMismatch.audit.push({ seq: 999, t: 999, at: 1999, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 1 } });
    expect(contextOf(replayV2(joinMismatch.write('v2-join-mismatch')))?.contextPressureEvents).toBeNull();

    const positiveAdmission = replayV2(healthyV2Run([], { admitted: 2 }).write('v2-empty-positive-admission'));
    expect(contextOf(positiveAdmission)?.contextPressureEvents).toBeNull();
    expect(contextOf(positiveAdmission)).toMatchObject({
      maxPromptTokens: null, totalCacheReadTokens: null, callsWithPromptUsage: null, promptUsageUnavailableCalls: null,
      minEffectiveMaxTokens: null, maxTokensUnavailableCalls: null, invalidEngineMaxTokensCalls: null, compactionCalls: null,
    });
    expect(sectionQuality(positiveAdmission, 'contextPressure').codes).toContain('malformed_record');

    const auditAdmission = healthyV2Run([], { admitted: 0 });
    auditAdmission.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const auditAdmissionMetrics = replayV2(auditAdmission.write('v2-empty-audit-admission'));
    expect(contextOf(auditAdmissionMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(auditAdmissionMetrics)?.callsWithPromptUsage).toBeNull();
    expect(sectionQuality(auditAdmissionMetrics, 'contextPressure').codes).toContain('malformed_record');

    const partialAudit = healthyV2Run([makeCall(1), makeCall(2)], { admitted: 2 });
    partialAudit.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const partialAuditMetrics = replayV2(partialAudit.write('v2-partial-audit-admissions'));
    expect(contextOf(partialAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(partialAuditMetrics)?.callsWithPromptUsage).toBe(2);
    expect(contextOf(partialAuditMetrics)?.totalCacheReadTokens).toBeNull();
    expect(sectionQuality(partialAuditMetrics, 'contextPressure').codes).toContain('malformed_record');

    const missingProgressAdmit = healthyV2Run([makeCall(1)], { admitted: 1 });
    missingProgressAdmit.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const progressAdmission = missingProgressAdmit.progress.find(row => row.op === 'model.call');
    if (!progressAdmission) throw new Error('missing progress model.call');
    progressAdmission.facts = {};
    const missingProgressMetrics = replayV2(missingProgressAdmit.write('v2-progress-missing-admit'));
    expect(contextOf(missingProgressMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(missingProgressMetrics, 'contextPressure').codes).toContain('malformed_record');

    const sessionMismatch = healthyV2Run([makeCall(1, { extra: { sessionID: 'other-session' } })], { admitted: 1 });
    sessionMismatch.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const sessionMismatchMetrics = replayV2(sessionMismatch.write('v2-session-mismatch'));
    expect(contextOf(sessionMismatchMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(sessionMismatchMetrics, 'contextPressure').codes).toContain('malformed_record');

    const auditGap = healthyV2Run([makeCall(1), makeCall(2), makeCall(3)], { admitted: 3 });
    auditGap.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    auditGap.log(121, 'model.call', 'root', 'coordinator', { admitNo: 3 });
    const auditGapMetrics = replayV2(auditGap.write('v2-audit-gap-vs-calls'));
    expect(contextOf(auditGapMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(auditGapMetrics, 'contextPressure').codes).toContain('malformed_record');

    const HUGE = 9007199254740991;
    const hugeState = healthyV2Run([makeCall(1)], { admitted: 1 });
    hugeState.state.admittedModelCalls = HUGE;
    const hugeStateMetrics = replayV2(hugeState.write('v2-huge-state'));
    expect(contextOf(hugeStateMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(hugeStateMetrics, 'contextPressure').codes).toContain('malformed_record');
    const hugeCall = replayV2(healthyV2Run([makeCall(HUGE)], { admitted: 1 }).write('v2-huge-call'));
    expect(contextOf(hugeCall)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(hugeCall, 'contextPressure').codes).toContain('malformed_record');
    const hugeAudit = healthyV2Run([makeCall(1)], { admitted: 1 });
    hugeAudit.log(120, 'model.call', 'root', 'coordinator', { admitNo: HUGE });
    const hugeAuditMetrics = replayV2(hugeAudit.write('v2-huge-audit'));
    expect(contextOf(hugeAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(hugeAuditMetrics, 'contextPressure').codes).toContain('malformed_record');

    // Normalized lossy model-calls records must prevent confirming zero events.
    const droppedConflict = healthyV2Run([makeCall(1), makeCall(2), { ...makeCall(2), finish: 'length' }], { admitted: 1 });
    droppedConflict.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const droppedConflictMetrics = replayV2(droppedConflict.write('v2-dropped-conflict'));
    expect(contextOf(droppedConflictMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(droppedConflictMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(droppedConflictMetrics)?.callsWithPromptUsage).toBe(1);
    expect(sectionQuality(droppedConflictMetrics, 'contextPressure').codes).toContain('conflicting_record');

    const droppedMalformed = healthyV2Run([makeCall(1), makeCall(0)], { admitted: 1 });
    droppedMalformed.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const droppedMalformedMetrics = replayV2(droppedMalformed.write('v2-dropped-malformed'));
    expect(contextOf(droppedMalformedMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(droppedMalformedMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(droppedMalformedMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(droppedMalformedMetrics, 'contextPressure').codes).toContain('malformed_record');

    const allMalformed = replayV2(healthyV2Run([makeCall(-1)], { admitted: 0 }).write('v2-all-malformed'));
    expect(contextOf(allMalformed)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(allMalformed, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['malformed_record'] });

    // Identity conflicts removed by stream binding and progress-only admissions still invalidate call-side zero counts.
    const progressSession = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    progressSession.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const progressSessionRow = progressSession.progress.find(row => row.op === 'model.call');
    if (!progressSessionRow) throw new Error('missing progress session row');
    progressSessionRow.sessionId = 'other-session';
    const progressSessionMetrics = replayV2(progressSession.write('v2-progress-session'));
    expect(contextOf(progressSessionMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(progressSessionMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(progressSessionMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(progressSessionMetrics)?.compactionCalls).toBeNull();
    expect(contextOf(progressSessionMetrics)?.callsWithPromptUsage).toBe(1);
    expect(sectionQuality(progressSessionMetrics, 'contextPressure').codes).toContain('malformed_record');

    const progressRole = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    progressRole.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const progressRoleRow = progressRole.progress.find(row => row.op === 'model.call');
    if (!progressRoleRow) throw new Error('missing progress role row');
    progressRoleRow.role = 'other-role';
    const progressRoleMetrics = replayV2(progressRole.write('v2-progress-role'));
    expect(contextOf(progressRoleMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(progressRoleMetrics)?.totalCacheReadTokens).toBeNull();
    expect(sectionQuality(progressRoleMetrics, 'contextPressure').codes).toContain('malformed_record');

    const progressExtra = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    progressExtra.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const extraSeq = Math.max(...progressExtra.progress.map(row => Number(row.seq))) + 1;
    progressExtra.progress.push({ v: 1, seq: extraSeq, at: 1000 + 121, elapsedMs: 121, runId: progressExtra.state.runId,
      sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } });
    const progressExtraMetrics = replayV2(progressExtra.write('v2-progress-extra-admission'));
    expect(contextOf(progressExtraMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(progressExtraMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(progressExtraMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(progressExtraMetrics)?.callsWithPromptUsage).toBe(1);
    expect(sectionQuality(progressExtraMetrics, 'contextPressure').codes).toContain('malformed_record');

    for (const admittedValue of ['missing', true] as const) {
      const noStateCount = healthyV2Run([], { admitted: 0 });
      noStateCount.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
      if (admittedValue === 'missing') delete (noStateCount.state as Record<string, unknown>).admittedModelCalls;
      else (noStateCount.state as Record<string, unknown>).admittedModelCalls = true;
      const noStateMetrics = replayV2(noStateCount.write(`v2-audit-admission-${String(admittedValue)}`));
      expect(sectionQuality(noStateMetrics, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });
      expect(contextOf(noStateMetrics)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));
    }

    // Missing seq must not fail the whole builder; positive events stay observable.
    const missingAuditSeq = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(missingAuditSeq, 1);
    missingAuditSeq.audit.push({ t: 140, at: 1140, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 1 } });
    const missingAuditSeqMetrics = replayV2(missingAuditSeq.write('v2-missing-audit-seq'));
    expect(contextOf(missingAuditSeqMetrics)?.contextPressureEvents).toBe(1);
    expect(sectionQuality(missingAuditSeqMetrics, 'contextPressure')).toMatchObject({ status: 'partial' });
    expect(sectionQuality(missingAuditSeqMetrics, 'contextPressure').codes).toContain('malformed_record');

    const missingProgressSeq = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(missingProgressSeq, 1);
    missingProgressSeq.progress.push({ v: 1, elapsedMs: 140, runId: missingProgressSeq.state.runId, sessionId: 'root',
      role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 1 } });
    const missingProgressSeqMetrics = replayV2(missingProgressSeq.write('v2-missing-progress-seq'));
    expect(contextOf(missingProgressSeqMetrics)?.contextPressureEvents).toBe(1);
    expect(sectionQuality(missingProgressSeqMetrics, 'contextPressure')).toMatchObject({ status: 'partial' });
    expect(sectionQuality(missingProgressSeqMetrics, 'contextPressure').codes).toContain('malformed_record');

    // Same-seq conflicting admissions on one or both sides invalidate call-side zero counts.
    const sameSeqProgress = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    sameSeqProgress.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const sameSeq = Math.max(...sameSeqProgress.progress.map(row => Number(row.seq))) + 1;
    sameSeqProgress.progress.push(
      { v: 1, seq: sameSeq, elapsedMs: 121, runId: sameSeqProgress.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } },
      { v: 1, seq: sameSeq, elapsedMs: 121, runId: sameSeqProgress.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 3 } },
    );
    const sameSeqProgressMetrics = replayV2(sameSeqProgress.write('v2-same-seq-progress'));
    expect(contextOf(sameSeqProgressMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(sameSeqProgressMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(sameSeqProgressMetrics)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(sameSeqProgressMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(sameSeqProgressMetrics)?.compactionCalls).toBeNull();
    expect(sectionQuality(sameSeqProgressMetrics, 'contextPressure').codes).toContain('malformed_record');

    const sameSeqAudit = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    sameSeqAudit.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const sameAuditSeq = Math.max(...sameSeqAudit.audit.map(row => Number(row.seq))) + 1;
    sameSeqAudit.audit.push(
      { seq: sameAuditSeq, t: 121, at: 1121, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 2 } },
      { seq: sameAuditSeq, t: 121, at: 1121, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 3 } },
    );
    const sameSeqAuditMetrics = replayV2(sameSeqAudit.write('v2-same-seq-audit'));
    expect(contextOf(sameSeqAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(sameSeqAuditMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(sameSeqAuditMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(sameSeqAuditMetrics, 'contextPressure').codes).toContain('malformed_record');

    // Legal root.continuation reuse of the last seq is excluded, not an admission conflict.
    const continuation = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    const callSeq = continuation.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    continuation.progress.push({ v: 1, seq: callSeq, elapsedMs: 121, runId: continuation.state.runId, sessionId: 'root',
      role: 'coordinator', op: 'root.continuation', status: 'observed', facts: {} });
    const continuationMetrics = replayV2(continuation.write('v2-root-continuation'));
    expect(sectionQuality(continuationMetrics, 'contextPressure')).toEqual({ status: 'complete', codes: [] });
    expect(contextOf(continuationMetrics)).toMatchObject({ contextPressureEvents: 0, totalCacheReadTokens: 2, callsWithPromptUsage: 1, compactionCalls: 0 });

    // Empty calls plus progress-only admission with state 0/missing/true.
    for (const admittedValue of ['zero', 'missing', true] as const) {
      const progressOnly = healthyV2Run([], { admitted: 0 });
      const seq = progressOnly.log(120, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' }) + 1;
      progressOnly.progress.push({ v: 1, seq, elapsedMs: 121, runId: progressOnly.state.runId, sessionId: 'root',
        role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 1 } });
      if (admittedValue === 'missing') delete (progressOnly.state as Record<string, unknown>).admittedModelCalls;
      else if (admittedValue === true) (progressOnly.state as Record<string, unknown>).admittedModelCalls = true;
      const progressOnlyMetrics = replayV2(progressOnly.write(`v2-progress-only-admission-${String(admittedValue)}`));
      expect(sectionQuality(progressOnlyMetrics, 'contextPressure').status).toBe('partial');
      expect(sectionQuality(progressOnlyMetrics, 'contextPressure').codes).toContain('malformed_record');
      expect(contextOf(progressOnlyMetrics)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));
    }

    // An invalid progress admission status (e.g. failed) must not be treated as a valid observed admission.
    const badStatus = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    badStatus.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const badStatusRow = badStatus.progress.find(row => row.op === 'model.call');
    if (!badStatusRow) throw new Error('missing progress status row');
    badStatusRow.status = 'failed';
    const badStatusMetrics = replayV2(badStatus.write('v2-bad-progress-status'));
    expect(contextOf(badStatusMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(badStatusMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(badStatusMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(badStatusMetrics, 'contextPressure').codes).toContain('malformed_record');

    // Audit missing must not disable progress-side admission anomaly detection.
    for (const anomaly of ['same-seq', 'missing-seq', 'duplicate-seq'] as const) {
      const auditMissing = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
      auditMissing.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
      const next = Math.max(...auditMissing.progress.map(row => Number(row.seq))) + 1;
      if (anomaly === 'same-seq') {
        auditMissing.progress.push(
          { v: 1, seq: next, elapsedMs: 121, runId: auditMissing.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } },
          { v: 1, seq: next, elapsedMs: 121, runId: auditMissing.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 3 } },
        );
      } else if (anomaly === 'missing-seq') {
        auditMissing.progress.push({ v: 1, elapsedMs: 121, runId: auditMissing.state.runId, sessionId: 'root',
          role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } });
      } else {
        auditMissing.progress.push({ v: 1, seq: next, elapsedMs: 121, runId: auditMissing.state.runId, sessionId: 'root',
          role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 1 } });
      }
      const auditMissingMetrics = replayV2(auditMissing.write(`v2-audit-missing-${anomaly}`, ['evidence/control-audit.json']));
      expect(contextOf(auditMissingMetrics)?.contextPressureEvents).toBeNull();
      expect(contextOf(auditMissingMetrics)?.totalCacheReadTokens).toBeNull();
      expect(contextOf(auditMissingMetrics)?.callsWithPromptUsage).toBe(1);
      expect(contextOf(auditMissingMetrics)?.promptUsageUnavailableCalls).toBeNull();
      expect(contextOf(auditMissingMetrics)?.compactionCalls).toBeNull();
      expect(sectionQuality(auditMissingMetrics, 'contextPressure').codes).toEqual(expect.arrayContaining(['audit_missing', 'malformed_record']));
    }

    // An admission candidate missing required event fields is an admission coverage defect, not silently ignored.
    for (const [source, field] of [
      ['audit', 't'], ['audit', 'sessionID'],
      ['progress', 'elapsedMs'], ['progress', 'sessionId'], ['progress', 'status'],
    ] as const) {
      const missingField = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
      missingField.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
      const seq = Math.max(...missingField.audit.map(row => Number(row.seq))) + 1;
      if (source === 'audit') {
        const row: Record<string, unknown> = { seq, t: 121, at: 1121, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 2 } };
        delete row[field];
        missingField.audit.push(row);
      } else {
        const row: Record<string, unknown> = { v: 1, seq, at: 1121, elapsedMs: 121, runId: missingField.state.runId,
          sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } };
        delete row[field];
        missingField.progress.push(row);
      }
      const missingFieldMetrics = replayV2(missingField.write(`v2-missing-field-${source}-${field}`));
      expect(contextOf(missingFieldMetrics)?.contextPressureEvents).toBeNull();
      expect(contextOf(missingFieldMetrics)?.totalCacheReadTokens).toBeNull();
      expect(contextOf(missingFieldMetrics)?.callsWithPromptUsage).toBe(1);
      expect(contextOf(missingFieldMetrics)?.promptUsageUnavailableCalls).toBeNull();
      expect(contextOf(missingFieldMetrics)?.compactionCalls).toBeNull();
      expect(sectionQuality(missingFieldMetrics, 'contextPressure').codes).toContain('malformed_record');
    }

    // Empty calls with audit missing and a progress admission conflict must stay partial, not unavailable(field_absent).
    const emptyProgressConflict = healthyV2Run([], { admitted: 0 });
    const conflictSeq = Math.max(...emptyProgressConflict.audit.map(row => Number(row.seq))) + 1;
    emptyProgressConflict.progress.push(
      { v: 1, seq: conflictSeq, elapsedMs: 121, runId: emptyProgressConflict.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } },
      { v: 1, seq: conflictSeq, elapsedMs: 121, runId: emptyProgressConflict.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 3 } },
    );
    const emptyProgressMetrics = replayV2(emptyProgressConflict.write('v2-empty-audit-missing-progress-conflict', ['evidence/control-audit.json']));
    expect(sectionQuality(emptyProgressMetrics, 'contextPressure').status).toBe('partial');
    expect(sectionQuality(emptyProgressMetrics, 'contextPressure').codes).toEqual(expect.arrayContaining(['audit_missing', 'malformed_record']));
    expect(contextOf(emptyProgressMetrics)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));

    // Same-seq malformed non-admission variants must still participate in canonical conflict comparison.
    const deniedComplete = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    const deniedSeq = deniedComplete.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    deniedComplete.progress.push({ v: 1, seq: deniedSeq, elapsedMs: 121, runId: deniedComplete.state.runId, sessionId: 'root',
      role: 'coordinator', op: 'model.call', status: 'denied', facts: { admitNo: 1 } });
    const deniedCompleteMetrics = replayV2(deniedComplete.write('v2-same-seq-denied-complete'));
    expect(contextOf(deniedCompleteMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(deniedCompleteMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(deniedCompleteMetrics)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(deniedCompleteMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(deniedCompleteMetrics)?.compactionCalls).toBeNull();
    expect(sectionQuality(deniedCompleteMetrics, 'contextPressure').codes).toContain('malformed_record');

    for (const [name, omitAudit, reverse] of [
      ['denied-malformed-no-audit', true, false],
      ['denied-malformed-audit', false, false],
      ['denied-malformed-reverse', false, true],
    ] as const) {
      const variant = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
      const seq = variant.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
      const deniedRow = { v: 1, seq, runId: variant.state.runId, sessionId: 'root', role: 'coordinator',
        op: 'model.call', status: 'denied', facts: { admitNo: 1 } };
      if (reverse) variant.progress.unshift(deniedRow);
      else variant.progress.push(deniedRow);
      const dir = variant.write(`v2-same-seq-${name}`, omitAudit ? ['evidence/control-audit.json'] : []);
      const metrics = replayV2(dir);
      expect(contextOf(metrics)?.contextPressureEvents).toBeNull();
      expect(contextOf(metrics)?.totalCacheReadTokens).toBeNull();
      expect(contextOf(metrics)?.callsWithPromptUsage).toBe(1);
      expect(contextOf(metrics)?.promptUsageUnavailableCalls).toBeNull();
      expect(contextOf(metrics)?.compactionCalls).toBeNull();
      expect(sectionQuality(metrics, 'contextPressure').codes).toContain('malformed_record');
      if (omitAudit) expect(sectionQuality(metrics, 'contextPressure').codes).toContain('audit_missing');
    }

    const deniedAudit = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    const auditDeniedSeq = deniedAudit.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    deniedAudit.audit.push({ seq: auditDeniedSeq, at: 1121, sessionID: 'root', op: 'model.call', allow: false, role: 'coordinator', detail: { admitNo: 1 } });
    const deniedAuditMetrics = replayV2(deniedAudit.write('v2-same-seq-audit-denied-malformed'));
    expect(contextOf(deniedAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(deniedAuditMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(deniedAuditMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(deniedAuditMetrics)?.compactionCalls).toBeNull();
    expect(sectionQuality(deniedAuditMetrics, 'contextPressure').codes).toContain('malformed_record');

    const invalidAuditSource = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    const invalidAuditSeq = invalidAuditSource.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const invalidAuditDir = invalidAuditSource.write('v2-audit-non-array');
    writeFileSync(join(invalidAuditDir, 'evidence', 'control-audit.json'), '{}');
    invalidAuditSource.progress.push(
      { v: 1, seq: invalidAuditSeq + 1, elapsedMs: 121, runId: invalidAuditSource.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } },
      { v: 1, seq: invalidAuditSeq + 1, elapsedMs: 121, runId: invalidAuditSource.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 3 } },
    );
    writeFileSync(join(invalidAuditDir, 'progress.jsonl'), invalidAuditSource.progress.map(row => `${JSON.stringify(row)}\n`).join(''));
    const invalidAuditMetrics = replayV2(invalidAuditDir);
    expect(contextOf(invalidAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(invalidAuditMetrics, 'contextPressure').codes).toEqual(expect.arrayContaining(['source_invalid', 'malformed_record']));

    const gap = healthyV2Run([makeCall(1), makeCall(3)], { admitted: 2 });
    gap.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    gap.log(121, 'model.call', 'root', 'coordinator', { admitNo: 3 });
    const gapMetrics = replayV2(gap.write('v2-admission-gap'));
    expect(contextOf(gapMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(gapMetrics, 'contextPressure').codes).toContain('malformed_record');

    const duplicate = healthyV2Run([makeCall(1)], { admitted: 1 });
    duplicate.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    duplicate.log(121, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const duplicateMetrics = replayV2(duplicate.write('v2-duplicate-admission'));
    expect(contextOf(duplicateMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(duplicateMetrics, 'contextPressure').codes).toContain('malformed_record');

    const crossSource = healthyV2Run([makeCall(1)], { admitted: 1 });
    crossSource.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const progressCall = crossSource.progress.find(row => row.op === 'model.call');
    if (!progressCall) throw new Error('missing progress model.call');
    progressCall.facts = { ...asRecord(progressCall.facts), admitNo: 2 };
    const crossMetrics = replayV2(crossSource.write('v2-cross-source-admission'));
    expect(contextOf(crossMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(crossMetrics)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(crossMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(crossMetrics)?.compactionCalls).toBeNull();
    expect(sectionQuality(crossMetrics, 'contextPressure').codes).toContain('malformed_record');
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
