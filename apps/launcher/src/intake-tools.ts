// 歷史 intake 工具（`challenge.list`、`challenge.read`）已退休；這裡只保留上下文投影仍使用的 `findChallenge`。
import type { PreparedChallenge } from './run-prep.js';

/** Thrown when an id names no challenge of this run. */
export class IntakeRefused extends Error { constructor(readonly code: string) { super(code); } }

export function findChallenge(challenges: PreparedChallenge[], id: unknown): PreparedChallenge {
  const found = typeof id === 'string' ? challenges.find(c => c.id === id) : undefined;
  if (!found) throw new IntakeRefused('challenge id');
  return found;
}
