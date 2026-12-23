import { describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../apps/launcher/src/control/audit-log.js';
import { ControlSettings } from '../../apps/launcher/src/control/control-settings.js';
import { UsageLedger } from '../../apps/launcher/src/control/usage-ledger.js';
import type { AuditRecord, Binding, ControlOptions } from '../../apps/launcher/src/control/types.js';

// V23 基礎層的單元測試：直接建構，不經 ControlService。

const binding = (role: Binding['role'], challengeId?: string) => ({ role, challengeId }) as Binding;

describe('AuditLog', () => {
  it('依序編號、套用當下的 binding，先寫入再通知', () => {
    const bindings = new Map<string, Binding>();
    const seen: Array<[number, number]> = [];
    const log: AuditLog = new AuditLog(bindings, record => { seen.push([record.seq, log.entries.length]); });
    expect(log.seq).toBe(0);
    expect(log.record('s', 'first', true)).toBe(1);
    bindings.set('s', binding('recon', 'X'));
    expect(log.record('s', 'second', false, 'why', { n: 1 })).toBe(2);
    expect(log.seq).toBe(2);
    expect(seen).toEqual([[1, 1], [2, 2]]);
    expect(Object.keys(log.entries[0]!)).toEqual(['seq', 't', 'at', 'sessionID', 'op', 'allow']);
    expect(Object.keys(log.entries[1]!)).toEqual(['seq', 't', 'at', 'sessionID', 'op', 'allow', 'reason', 'detail', 'role', 'challengeId']);
  });

  it('t 相對於建構時刻，每筆依序讀兩次時鐘', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_005).mockReturnValueOnce(1_006);
    try {
      const records: AuditRecord[] = [];
      const log = new AuditLog(new Map(), record => records.push(record));
      log.record('s', 'op', true);
      expect(log.startedAt).toBe(1_000);
      expect(records[0]).toMatchObject({ t: 5, at: 1_006 });
      expect(now).toHaveBeenCalledTimes(3);
    } finally { now.mockRestore(); }
  });
});

const settingsOf = (options: Partial<ControlOptions>) => new ControlSettings({ budget: {}, ...options } as ControlOptions);

describe('ControlSettings', () => {
  it('部署預設與明確模式分開保存，static-analyst 需要明確開啟', () => {
    const settings = settingsOf({});
    expect(settings.explicitDeploymentMode).toBeUndefined();
    expect(settings.deployment.mode).toBe('local-docker');
    expect([...settings.disabledRoles]).toEqual(['static-analyst']);
    expect(settings.activeDispatchRoles('coordinator')).not.toContain('static-analyst');
    expect(settings.deploymentSnapshot()).toEqual({ mode: 'local-docker', callback: { policy: 'disabled' } });
    const enabled = settingsOf({ budget: { allowParallelStaticAnalysis: true } as ControlOptions['budget'], disabledRoles: ['reference'] });
    expect([...enabled.disabledRoles]).toEqual(['reference']);
  });

  it('判斷讀呼叫當下的 options', () => {
    const options = { budget: {}, context: {} } as ControlOptions;
    const settings = new ControlSettings(options);
    expect([settings.solverClosureConfigured(), settings.solverCheckpointConfigured(), settings.contextPressureConfigured()]).toEqual([false, false, false]);
    Object.assign(options.budget, { solverCheckpointGraceCalls: 1, solverCheckpointAfterModelCalls: 2, contextPressureWarnRatio: 0.5 });
    expect([settings.solverClosureConfigured(), settings.solverCheckpointConfigured(), settings.contextPressureConfigured()]).toEqual([true, true, true]);
    options.context = { workbook: false };
    expect(settings.contextSettings().workbook).toBe(false);
  });

  it('body pacing 要求開啟且明確指定 local-docker', () => {
    const budget = { allowHttpBodyPacing: true } as ControlOptions['budget'];
    expect(settingsOf({ budget }).httpBodyPacingEnabled()).toBe(false);
    const explicit = settingsOf({ budget, deployment: { mode: 'local-docker' } });
    expect(explicit.httpBodyPacingEnabled()).toBe(true);
    expect(explicit.httpBounds()).toMatchObject({ bodyPacingEnabled: true });
    expect(explicit.httpBounds()).toHaveProperty('bodyPacingMaxChunks');
    expect(settingsOf({}).httpBounds()).not.toHaveProperty('bodyPacingMaxChunks');
  });

  it('授權的 HTTP 端點只含指定題目的非 TCP URL', () => {
    const challenges = [{ id: 'X', target: { protocol: 'http', url: 'http://a.example.test/' }, extraTargets: [{ protocol: 'tcp', host: 'b.example.test', port: 1 }] }] as unknown as ControlOptions['challenges'];
    const settings = settingsOf({ challenges });
    expect(settings.authorizedHttpEntries('X')).toEqual([{ url: 'http://a.example.test/', allowInsecureTls: true }]);
    expect(settings.authorizedHttpEntries(undefined)).toEqual([]);
  });

  it('預取掛載只列容器路徑且去重', () => {
    const toolMounts = [{ source: '/host/a', target: '/deps/a' }, { source: '/host/b', target: '/deps/a' }];
    expect(settingsOf({ toolMounts }).prefetchedMountTargets()).toEqual(['/deps/a']);
  });
});

describe('UsageLedger 准入帳', () => {
  it('按 admitNo 保存上限與投影位元組', () => {
    const ledger = new UsageLedger(new Map());
    expect([ledger.admissionCapOf(1), ledger.admissionProjectionBytesOf(1)]).toEqual([undefined, undefined]);
    ledger.setAdmissionCap(1, 100);
    ledger.setAdmissionProjectionBytes(1, 0);
    expect([ledger.admissionCapOf(1), ledger.admissionProjectionBytesOf(1)]).toEqual([100, 0]);
  });

  it('每個 admitNo 的最終用量只能認領一次', () => {
    const ledger = new UsageLedger(new Map());
    expect([ledger.claimUsageRecord(1), ledger.claimUsageRecord(1), ledger.claimUsageRecord(2)]).toEqual([true, false, true]);
  });
});
