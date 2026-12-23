/**
 * 受管 HTTP 的宿主側存取：授權目標、每個會話的 adapter 與每一跳的額度／可達性記帳（V23 §2）。
 * 目標與身分一律由宿主綁定，不取自模型參數；adapter 的登記仍歸 ResourceLedger。
 */
import type { ArtifactPublisher } from '../artifact-tools.js';
import { DEFAULT_REACHABILITY_TIMEOUT_MS } from '../challenges.js';
import type { HttpLedger } from '../http-ledger.js';
import { createHttpTools, type HttpOperation } from '../http-tools.js';
import type { TargetReachability } from '../target-reachability.js';
import { readWorkspaceBytes, type WorkspaceRoots } from '../workspace-tools.js';
import type { ControlSettings } from './control-settings.js';
import { ControlDenied } from './policy.js';
import type { ResourceLedger } from './resource-ledger.js';
import type { Binding, ControlOptions } from './types.js';

export interface HttpAccessDeps {
  /** 一律當下取值；建構時 facade 的其他成員可能尚未建立。 */
  options(): Pick<ControlOptions, 'runId' | 'challenges' | 'redactions' | 'createHttpTools'>;
  settings(): Pick<ControlSettings, 'authorizedHttpEntries' | 'deployment'>;
  ledger(): Pick<ResourceLedger, 'admitHttpHop' | 'httpAdapterOf' | 'cookieJar' | 'rememberHttpAdapter'>;
  httpLedger(): Pick<HttpLedger, 'hopStarted' | 'hopResponded' | 'hopRejected'>;
  reachability(): Pick<TargetReachability, 'responded' | 'refused'>;
  publications(): Pick<ArtifactPublisher, 'bytes'>;
}

export class HttpAccess {
  constructor(private readonly deps: HttpAccessDeps) {}

  private get options() { return this.deps.options(); }
  private get settings() { return this.deps.settings(); }
  private get ledger() { return this.deps.ledger(); }
  private get httpLedger() { return this.deps.httpLedger(); }
  private get reachability() { return this.deps.reachability(); }
  private get publications() { return this.deps.publications(); }

  httpTarget(binding: Binding): string | undefined { return this.settings.authorizedHttpEntries(binding.challengeId)[0]?.url; }
  /** Host hop accounting shared by http.request and http.batch: ledger and reachability facts are bound to the challenge, never taken from model args. */
  httpHopHooks(binding: Binding, target: string): Pick<HttpOperation, 'onHop' | 'admitHop'> {
    const challengeId = binding.challengeId!;
    return {
      onHop: (event, detail, hopOrigin) => {
        const origin = hopOrigin ?? new URL(target).origin;
        if (event === 'started') this.httpLedger.hopStarted(challengeId);
        else if (event === 'responded') { this.httpLedger.hopResponded(challengeId); this.reachability.responded(challengeId, binding.sessionID, hopOrigin); }
        else if (detail) this.reachability.refused(challengeId, { origin, address: detail.address, port: detail.port, source: binding.sessionID,
          probeTimeoutMs: this.options.challenges?.find(c => c.id === challengeId)?.reachability?.timeoutMs ?? DEFAULT_REACHABILITY_TIMEOUT_MS });
      },
      admitHop: origin => {
        const admission = this.ledger.admitHttpHop(origin ?? target);
        if (typeof admission === 'string') this.httpLedger.hopRejected(challengeId, admission);
        return admission;
      }
    };
  }
  httpAdapter(binding: Binding, roots: WorkspaceRoots): { adapter: ReturnType<typeof createHttpTools>; target: string } {
    const entries = this.settings.authorizedHttpEntries(binding.challengeId);
    const target = entries[0]?.url;
    if (!target) throw new ControlDenied('http target');
    let adapter = this.ledger.httpAdapterOf(binding.sessionID);
    if (!adapter) {
      const jar = this.ledger.cookieJar(binding.challengeId!);
      const run = this.options.runId ?? 'run';
      const challengeId = binding.challengeId!;
      const remoteMode = this.settings.deployment.mode === 'remote-competition';
      adapter = (this.options.createHttpTools ?? createHttpTools)({
        target,
        authorizedTargets: entries,
        defaultTlsStrict: remoteMode,
        enforceHostHeaderScope: remoteMode,
        jar,
        workDir: roots.workDir,
        redactions: this.options.redactions,
        readBody: (path, maxBytes) => readWorkspaceBytes(roots, path, maxBytes, {
          sizeCode: 'body',
          readPublished: async ref => (await this.publications.bytes(run, challengeId, ref)).bytes
        })
      });
      this.ledger.rememberHttpAdapter(binding.sessionID, adapter);
    }
    return { adapter, target };
  }
}
