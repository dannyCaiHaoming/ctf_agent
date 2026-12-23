// 重複工具呼叫與結果停滯的機械訊號（非語義判定）。
import { object } from './redaction.js';
import type { ProgressEvent } from './types.js';

export function repeated(events: readonly ProgressEvent[]): Array<{ tool: string; fingerprint: string; summary: Record<string, unknown>; count: number; calls: string[] }> {
  const groups = new Map<string, { tool: string; fingerprint: string; summary: Record<string, unknown>; count: number; calls: string[] }>();
  for (const event of events) {
    if (event.op !== 'tool.registered') continue;
    const fingerprint = typeof event.facts?.argFingerprint === 'string' ? event.facts.argFingerprint : undefined;
    const tool = typeof event.facts?.tool === 'string' ? event.facts.tool : undefined;
    if (!fingerprint || !tool) continue;
    const key = `${tool}/${fingerprint}`;
    const found = groups.get(key);
    const call = typeof event.facts?.callID === 'string' ? event.facts.callID : '';
    if (found) { found.count++; found.calls.push(call); }
    else groups.set(key, { tool, fingerprint, summary: object(event.facts?.safeArgs), count: 1, calls: call ? [call] : [] });
  }
  return [...groups.values()].filter(group => group.count >= 2).sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool));
}

/**
 * Role-review design §3.1 (C4): per-challenge outcome stagnation from host-hashed results only (never text or arguments).
 * Counts settled http.request/job.run results carrying outcomeFingerprint, plus mechanical exploration-closure count
 * (`closuresSinceReview`: `solver.closure` with `trigger !== 'time_reserve'` since the latest applicable Critic note or
 * proposed candidate registration). A workbook entry or a publication with a not-yet-seen sha256 for the challenge breaks
 * the consecutive outcome run and restarts toolsSinceWorkbookChange. Mechanical facts, not a semantic dead-loop verdict.
 */
const STAGNATION_TOOLS = new Set(['http.request', 'job.run']);
const STAGNATION_REPEATED_MAX = 5;
interface StagnationSignal {
  challenge: string;
  consecutiveSameOutcome: number;
  lastRepeatedTool: string | null;
  toolsSinceWorkbookChange: number;
  closuresSinceReview: number;
  repeatedOutcomes: Array<{ tool: string; outcomeFingerprint: string; count: number }>;
}
export function stagnationEntries(events: readonly ProgressEvent[]): Array<{ signal: StagnationSignal; hasOutcomes: boolean }> {
  const byChallenge = new Map<string, { consecutive: number; lastKey?: string; lastTool?: string; since: number; closures: number; counts: Map<string, { tool: string; outcomeFingerprint: string; count: number }>; seen: Set<string> }>();
  const state = (challenge: string) => {
    let found = byChallenge.get(challenge);
    if (!found) { found = { consecutive: 0, since: 0, closures: 0, counts: new Map(), seen: new Set() }; byChallenge.set(challenge, found); }
    return found;
  };
  for (const event of events) {
    if (event.status === 'denied' || event.status === 'unknown') continue;
    const facts = object(event.facts);
    if (event.op === 'progress.note' && event.role === 'recovery-critic') {
      const noteChallenge = typeof facts.challenge === 'string' && facts.challenge.trim() ? facts.challenge.trim() : undefined;
      if (noteChallenge !== undefined) {
        const s = byChallenge.get(noteChallenge);
        if (s) s.closures = 0;
      } else {
        for (const s of byChallenge.values()) s.closures = 0;
      }
      continue;
    }
    if (event.op === 'solver.closure') {
      const ch = event.challenge ?? (typeof facts.challengeId === 'string' && facts.challengeId.trim() ? facts.challengeId.trim() : null);
      if (ch && facts.trigger !== 'time_reserve') state(ch).closures++;
      continue;
    }
    if (!event.challenge) continue;
    if (event.op === 'tool.settled') {
      const tool = typeof facts.tool === 'string' ? facts.tool : '', outcomeFingerprint = typeof facts.outcomeFingerprint === 'string' ? facts.outcomeFingerprint : '';
      if (!STAGNATION_TOOLS.has(tool) || !outcomeFingerprint) continue;
      const s = state(event.challenge), key = `${tool}/${outcomeFingerprint}`;
      s.consecutive = s.lastKey === key ? s.consecutive + 1 : 1;
      s.lastKey = key; s.lastTool = tool; s.since++;
      const group = s.counts.get(key);
      if (group) group.count++; else s.counts.set(key, { tool, outcomeFingerprint, count: 1 });
      continue;
    }
    const isNewArtifact = event.op === 'artifact.published' && typeof facts.sha256 === 'string' && !state(event.challenge).seen.has(facts.sha256);
    if (event.op !== 'workbook.entry' && !isNewArtifact) continue;
    const s = state(event.challenge);
    if (isNewArtifact) s.seen.add(facts.sha256 as string);
    if (event.op === 'workbook.entry' && facts.slot === 'candidate' && (facts.status === undefined || facts.status === 'proposed')) s.closures = 0;
    s.consecutive = 0; s.lastKey = undefined; s.since = 0;
  }
  return [...byChallenge.entries()].filter(([, s]) => s.counts.size > 0 || s.closures > 0).map(([challenge, s]) => ({
    hasOutcomes: s.counts.size > 0,
    signal: {
      challenge, consecutiveSameOutcome: s.consecutive, lastRepeatedTool: s.consecutive >= 2 ? s.lastTool ?? null : null, toolsSinceWorkbookChange: s.since,
      closuresSinceReview: s.closures,
      repeatedOutcomes: [...s.counts.values()].filter(g => g.count >= 2).sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool) || a.outcomeFingerprint.localeCompare(b.outcomeFingerprint))
        .slice(0, STAGNATION_REPEATED_MAX).map(g => ({ ...g }))
    }
  }));
}
export function stagnation(events: readonly ProgressEvent[]): StagnationSignal[] {
  return stagnationEntries(events).map(entry => entry.signal);
}
