/** 控制層的稽核紀錄：擁有紀錄陣列、序號與起始時間。全部同步。 */
import type { AuditRecord, Binding } from './types.js';

export class AuditLog {
  readonly entries: AuditRecord[] = [];
  private lastSeq = 0;
  /** Epoch ms of construction; audit `t` is relative to it. */
  readonly startedAt = Date.now();
  constructor(private readonly bindings: Pick<ReadonlyMap<string, Binding>, 'get'>, private readonly onAudit: (record: AuditRecord) => void) {}

  /** 最後一筆紀錄的序號；尚無紀錄時為 0。 */
  get seq(): number { return this.lastSeq; }

  record(sessionID: string, op: string, allow: boolean, reason?: string, detail?: unknown): number {
    const binding = this.bindings.get(sessionID);
    const record: AuditRecord = { seq: ++this.lastSeq, t: Date.now() - this.startedAt, at: Date.now(), sessionID, op, allow,
      ...(reason ? { reason } : {}), ...(detail === undefined ? {} : { detail }),
      ...(binding ? { role: binding.role } : {}), ...(binding?.challengeId ? { challengeId: binding.challengeId } : {}) };
    this.entries.push(record);
    this.onAudit(record);
    return record.seq;
  }
}
