// G §4.7: the target-unreachable judgement with an injected clock and probe; no sockets, no model.
import { describe, expect, it } from 'vitest';
import { TargetReachability, type ReachabilityProbeResult, type TargetReachabilityChange } from '../../apps/launcher/src/target-reachability.js';

const ORIGIN = 'http://target.test:8080';
const MINUTE = 60_000;

function setup(options: { refusals?: number; spanMs?: number } = {}) {
  let now = 1_000_000;
  const changes: TargetReachabilityChange[] = [];
  const probes: Array<{ host: string; port: number; timeoutMs: number; settle: (result: ReachabilityProbeResult) => void; fail: () => void }> = [];
  const judge = new TargetReachability({
    refusals: options.refusals ?? 10, spanMs: options.spanMs ?? 5 * MINUTE, now: () => now,
    probe: (host, port, timeoutMs) => new Promise((settle, fail) => { probes.push({ host, port, timeoutMs, settle, fail: () => fail(new Error('probe failed')) }); }),
    onChange: change => changes.push(change)
  });
  const refuse = (challenge = 'X', source = 'solver') => judge.refused(challenge, { origin: ORIGIN, address: '10.0.0.7', port: 8080, probeTimeoutMs: 3000, source });
  const advance = (ms: number) => { now += ms; };
  const settled = () => new Promise<void>(done => setImmediate(done));
  return { judge, changes, probes, refuse, advance, settled, now: () => now };
}

describe('G §4.7 target reachability judgement', () => {
  it('does not probe after 9 refusals however long they span', () => {
    const t = setup();
    for (let i = 0; i < 9; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(0);
    expect(t.judge.fact('X')).toBeUndefined();
  });

  it('does not probe at 10 refusals while the span is short, and probes once the span is long enough', () => {
    const t = setup();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(1000); }
    expect(t.probes).toHaveLength(0);
    t.advance(5 * MINUTE);
    t.refuse();
    expect(t.probes).toHaveLength(1);
    expect(t.probes[0]).toMatchObject({ host: '10.0.0.7', port: 8080, timeoutMs: 3000 });
  });

  it('establishes the fact when the probe cannot connect', async () => {
    const t = setup();
    const first = t.now();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.settle({ reachable: false, error: 'ECONNREFUSED' });
    await t.settled();
    const fact = { kind: 'target.unreachable', origin: ORIGIN, firstSeenAt: first, count: 10, confirmedAt: t.now() };
    expect(t.judge.fact('X')).toEqual(fact);
    expect(t.changes).toEqual([{ state: 'established', challengeId: 'X', fact, source: 'solver' }]);
    expect(t.judge.snapshot()).toEqual({ X: { origin: ORIGIN, firstSeenAt: first, count: 10, confirmedAt: t.now(), clearedAt: null, active: true } });
  });

  it('resets the count and states no fact when the probe connects', async () => {
    const t = setup();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(MINUTE); }
    t.probes[0]!.settle({ reachable: true });
    await t.settled();
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.changes).toEqual([]);
    // the count starts again from zero: nine more refusals do not reach the threshold
    for (let i = 0; i < 9; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(1);
  });

  it('lets any response reset the count and clear an established fact, once', async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) { t.refuse(); t.advance(MINUTE); }
    t.judge.responded('X', 'solver');
    for (let i = 0; i < 9; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(0);
    t.refuse();
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.settle({ reachable: false });
    await t.settled();
    const established = t.judge.fact('X')!;
    expect(established).toBeDefined();
    t.advance(MINUTE);
    t.judge.responded('X', 'other-session');
    t.judge.responded('X', 'other-session');
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.changes.map(c => c.state)).toEqual(['established', 'cleared']);
    expect(t.changes[1]).toEqual({ state: 'cleared', challengeId: 'X', fact: established, clearedAt: t.now(), source: 'other-session' });
    expect(t.judge.snapshot().X).toMatchObject({ clearedAt: t.now(), active: false, count: established.count });
  });

  it('ignores a probe verdict that arrives after a response', async () => {
    const t = setup();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(MINUTE); }
    t.judge.responded('X', 'solver');
    t.probes[0]!.settle({ reachable: false });
    await t.settled();
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.changes).toEqual([]);
  });

  it('runs one probe at a time and keeps the established fact stable under further refusals', async () => {
    const t = setup();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(MINUTE); }
    for (let i = 0; i < 5; i++) t.refuse();
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.settle({ reachable: false });
    await t.settled();
    const fact = t.judge.fact('X');
    for (let i = 0; i < 20; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(1);
    expect(t.judge.fact('X')).toBe(fact);
    expect(t.changes).toHaveLength(1);
  });

  it('gives no verdict when the probe itself fails, and asks again on the next refusal', async () => {
    const t = setup({ refusals: 2, spanMs: MINUTE });
    t.refuse(); t.advance(MINUTE); t.refuse();
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.fail();
    await t.settled();
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.changes).toEqual([]);
    t.refuse();
    expect(t.probes).toHaveLength(2);
  });

  it('does nothing when the threshold is 0', () => {
    const t = setup({ refusals: 0 });
    for (let i = 0; i < 50; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(0);
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.judge.snapshot()).toEqual({});
  });

  it('keeps challenges apart', async () => {
    const t = setup({ refusals: 2, spanMs: MINUTE });
    t.refuse('X'); t.advance(MINUTE); t.refuse('X'); t.refuse('Y');
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.settle({ reachable: false });
    await t.settled();
    expect(t.judge.fact('X')).toBeDefined();
    expect(t.judge.fact('Y')).toBeUndefined();
    t.judge.responded('Y', 'solver');
    expect(t.judge.fact('X')).toBeDefined();
  });
});
