// G §4.7: when does a challenge's target count as unreachable. Pure state logic; the clock and the TCP probe are injected.
// Only refused connections (ECONNREFUSED) count; any HTTP response resets; timeouts and other errors never reach this module.
// The module only states a fact. It never stops a run and never blocks a request.

export interface ReachabilityProbeResult { reachable: boolean; error?: string }
export type ReachabilityProbe = (host: string, port: number, timeoutMs: number) => Promise<ReachabilityProbeResult>;

export interface TargetUnreachableFact {
  kind: 'target.unreachable';
  origin: string;
  firstSeenAt: number;
  count: number;
  confirmedAt: number;
}

export interface TargetReachabilityChange {
  state: 'established' | 'cleared';
  challengeId: string;
  fact: TargetUnreachableFact;
  /** Set when `state` is `cleared`. */
  clearedAt?: number;
  /** The caller's identifier for the event that caused the change (for example a session id). */
  source: string;
}

/** One entry per challenge: the latest fact and, once it was cleared, when. Empty object when nothing happened. */
export interface TargetUnreachableSnapshot {
  [challengeId: string]: { origin: string; firstSeenAt: number; count: number; confirmedAt: number; clearedAt: number | null; active: boolean };
}

export interface TargetReachabilityOptions {
  /** Refusals needed before a probe; 0 disables the whole mechanism. */
  refusals: number;
  /** Minimum time between the first and the latest counted refusal. */
  spanMs: number;
  /** Epoch milliseconds. */
  now: () => number;
  probe: ReachabilityProbe;
  onChange: (change: TargetReachabilityChange) => void;
}

interface State {
  challengeId: string;
  origin: string;
  count: number;
  firstSeenAt: number | null;
  address: string;
  port: number;
  probeTimeoutMs: number;
  source: string;
  probing: boolean;
  /** Bumped by every reset; a probe that finishes after a reset or response is stale and ignored. */
  generation: number;
  fact?: TargetUnreachableFact;
  last?: { fact: TargetUnreachableFact; clearedAt: number | null };
}

export class TargetReachability {
  private readonly states = new Map<string, State>();
  constructor(private readonly options: TargetReachabilityOptions) {}

  private key(challengeId: string, origin: string): string { return `${challengeId}\0${origin}`; }

  /** The fact that currently holds for the challenge (or a specific origin), if any. */
  fact(challengeId: string, origin?: string): TargetUnreachableFact | undefined {
    if (origin !== undefined) return this.states.get(this.key(challengeId, origin))?.fact;
    for (const state of this.states.values()) {
      if (state.challengeId === challengeId && state.fact) return state.fact;
    }
    return undefined;
  }

  snapshot(): TargetUnreachableSnapshot {
    const picked = new Map<string, State>();
    for (const state of this.states.values()) {
      if (!state.last) continue;
      const prior = picked.get(state.challengeId);
      if (!prior || (!prior.fact && state.fact) || (Boolean(prior.fact) === Boolean(state.fact) && state.last.fact.confirmedAt > prior.last!.fact.confirmedAt)) {
        picked.set(state.challengeId, state);
      }
    }
    const out: TargetUnreachableSnapshot = {};
    for (const [challengeId, state] of picked) {
      const { origin, firstSeenAt, count, confirmedAt } = state.last!.fact;
      out[challengeId] = { origin, firstSeenAt, count, confirmedAt, clearedAt: state.last!.clearedAt, active: state.fact !== undefined };
    }
    return out;
  }

  /** One refused connection on a hop to `origin`; `address`/`port` are what that hop connected to. */
  refused(challengeId: string, input: { origin: string; address: string; port: number; probeTimeoutMs: number; source: string }): void {
    if (this.options.refusals === 0) return;
    const now = this.options.now();
    const stateKey = this.key(challengeId, input.origin);
    let state = this.states.get(stateKey);
    if (!state) {
      state = { challengeId, origin: input.origin, count: 0, firstSeenAt: null, address: input.address, port: input.port, probeTimeoutMs: input.probeTimeoutMs, source: input.source, probing: false, generation: 0 };
      this.states.set(stateKey, state);
    }
    // While the fact holds, nothing changes: the presented view stays stable until a response clears it.
    if (state.fact) return;
    state.origin = input.origin; state.address = input.address; state.port = input.port; state.probeTimeoutMs = input.probeTimeoutMs; state.source = input.source;
    state.count++;
    state.firstSeenAt ??= now;
    if (state.probing || state.count < this.options.refusals || now - state.firstSeenAt < this.options.spanMs) return;
    void this.confirm(state);
  }

  /** Any HTTP response from the target origin (or challenge if omitted): reset the count and clear an established fact. */
  responded(challengeId: string, source: string, origin?: string): void {
    const targets = origin !== undefined
      ? (this.states.has(this.key(challengeId, origin)) ? [this.states.get(this.key(challengeId, origin))!] : [])
      : [...this.states.values()].filter(s => s.challengeId === challengeId);
    for (const state of targets) {
      state.generation++;
      state.count = 0;
      state.firstSeenAt = null;
      if (!state.fact) continue;
      const fact = state.fact;
      const clearedAt = this.options.now();
      state.fact = undefined;
      state.last = { fact, clearedAt };
      this.options.onChange({ state: 'cleared', challengeId: state.challengeId, fact, clearedAt, source });
    }
  }

  private async confirm(state: State): Promise<void> {
    state.probing = true;
    const generation = state.generation;
    let reachable = true;
    try { reachable = (await this.options.probe(state.address, state.port, state.probeTimeoutMs)).reachable; }
    catch { state.probing = false; return; } // the probe itself failed: no verdict, the next refusal asks again
    state.probing = false;
    if (state.generation !== generation) return; // a response arrived while probing
    if (reachable) { state.generation++; state.count = 0; state.firstSeenAt = null; return; }
    const fact: TargetUnreachableFact = { kind: 'target.unreachable', origin: state.origin, firstSeenAt: state.firstSeenAt!, count: state.count, confirmedAt: this.options.now() };
    state.fact = fact;
    state.last = { fact, clearedAt: null };
    this.options.onChange({ state: 'established', challengeId: state.challengeId, fact, source: state.source });
  }
}
