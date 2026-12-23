/**
 * 各會話可見的工作區根目錄，以及由它推導的 read 路徑判斷、job 綁定、發布物讀取與產物來源（V23 §2）。
 * 擁有每個會話只跑一次的目錄建立登記；同一批路徑規則放在一處，避免各工具各自拼路徑。
 */
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ArtifactPublisher, ArtifactSource } from '../artifact-tools.js';
import type { CallbackManager } from '../callback-tools.js';
import type { JobBinding } from '../job-tools.js';
import type { WorkspaceRoots } from '../workspace-tools.js';
import type { DispatchState } from './dispatch-state.js';
import type { EvidenceFacts } from './evidence-facts.js';
import { CHALLENGE_ROLES, ControlDenied, READ_PATH_HINT_WORKSPACE, READ_PATH_HINT_NO_WORKSPACE } from './policy.js';
import type { Binding, ControlOptions, Role } from './types.js';

export interface SessionRootsDeps {
  /** 一律當下取值；建構時 facade 的其他成員可能尚未建立。 */
  options(): ControlOptions;
  callbacks(): Pick<CallbackManager, 'availability'>;
  dispatch(): Pick<DispatchState, 'live' | 'runningExecutionOf'>;
  evidence(): Pick<EvidenceFacts, 'checkVisibleRef'>;
  publications(): Pick<ArtifactPublisher, 'bytes'>;
  stopReason(): string | undefined;
}

export class SessionRoots {
  private readonly rootsReady = new Map<string, Promise<void>>();

  constructor(private readonly deps: SessionRootsDeps) {}

  private get options() { return this.deps.options(); }
  private get callbacks() { return this.deps.callbacks(); }
  private get dispatch() { return this.deps.dispatch(); }
  private get evidence() { return this.deps.evidence(); }
  private get publications() { return this.deps.publications(); }
  private get stopReason() { return this.deps.stopReason(); }

  initializeRoots(binding: Binding): Promise<void> {
    let ready = this.rootsReady.get(binding.sessionID);
    if (!ready) {
      const roots = this.roots(binding);
      ready = this.createRoots(binding, roots).then(() => {
        if (this.stopReason) throw new ControlDenied('run stopped'); this.dispatch.live(binding);
      });
      this.rootsReady.set(binding.sessionID, ready);
    }
    return ready;
  }

  /** V14: a static-analyst creates only its private work directory; the shared `published/` may therefore be missing for it. */
  async createRoots(binding: Binding, roots: WorkspaceRoots): Promise<void> {
    await Promise.all([roots.workDir, ...(binding.role === 'static-analyst' ? [] : [roots.publishedDir, ...(roots.callbacksDir ? [roots.callbacksDir] : [])])]
      .map(dir => mkdir(dir, { recursive: true })));
  }
  roots(binding: Binding): WorkspaceRoots {
    const challenge = this.options.challenges!.find(c => c.id === binding.challengeId)!;
    const base = dirname(challenge.materialsDir);
    // Callback bodies live in a host-owned sibling of work/, never under the container-writable work/ mount (read-only in containers).
    const callbacksDir = binding.role !== 'static-analyst' && this.callbacks.availability().status === 'available' ? { callbacksDir: join(base, 'callbacks', binding.sessionID) } : {};
    return { materialsDir: challenge.materialsDir, publishedDir: join(base, 'published'), workDir: join(base, 'work', binding.sessionID), ...callbacksDir };
  }
  jobBinding(binding: Binding, roots: WorkspaceRoots): JobBinding { return { sessionId: binding.sessionID, challengeId: binding.challengeId!, ...roots }; }
  /** C design section 3.2 item 1: diagnostic-only classification of a denied `read` path; never widens access.
   * Matched lexically against `workdir` (the sandbox cwd `read` resolves relative paths against), not against
   * the host-side workspace roots used by `workspace.*` — those are different directories (see design §3.2). */
  private readPathRootTag(target: string): 'materials' | 'work' | 'published' | 'skill' | 'outside' {
    const rel = relative(this.options.workdir, target);
    if (rel.startsWith('..') || isAbsolute(rel)) return 'outside';
    const segments = rel.split(sep);
    if (segments[0] === 'materials') return 'materials';
    if (segments[0] === 'work') return 'work';
    if (segments[0] === 'published') return 'published';
    if (segments[0] === 'config' && segments.includes('skills')) return 'skill';
    return 'outside';
  }

  /** Returns the admitted path relative to the skill root (empty for the root itself). */
  async checkReadPath(args: Record<string, unknown>, role: Role): Promise<string> {
    const hint = CHALLENGE_ROLES.includes(role) ? READ_PATH_HINT_WORKSPACE : READ_PATH_HINT_NO_WORKSPACE;
    const raw = typeof args.filePath === 'string' ? args.filePath : typeof args.path === 'string' ? args.path : '';
    if (!raw) throw new ControlDenied('read path', 'rootTag=outside path=<missing>', hint);
    const target = isAbsolute(raw) ? raw : resolve(this.options.workdir, raw);
    let real: string;
    let root: string;
    try {
      real = await realpath(target);
      root = await realpath(this.options.skillRoot);
    } catch { throw new ControlDenied('read path', `rootTag=${this.readPathRootTag(target)} path=${raw}`, hint); }
    if (real !== root && !real.startsWith(root + sep)) throw new ControlDenied('read path', `rootTag=${this.readPathRootTag(real)} path=${raw}`, hint);
    return real === root ? '' : real.slice(root.length + 1);
  }

  /** `published/<ref>.bin` workspace path to the bytes of a publication this session may see. Deliberately not async: the shape and visibility checks throw synchronously, before the single await of the caller. */
  publishedBytes(binding: Binding, run: string, path: string) {
    const match = /^published\/([\w-]+)\.bin$/.exec(path);
    if (!match) throw new ControlDenied('artifact source');
    this.evidence.checkVisibleRef(binding, run, match[1]);
    return this.publications.bytes(run, binding.challengeId!, match[1]);
  }
  source(binding: Binding, kind: ArtifactSource['kind'], resource: string, execution?: string): ArtifactSource {
    const e=execution ?? this.dispatch.runningExecutionOf(binding.sessionID)?.ref;
    if(!e) throw new ControlDenied('artifact execution');
    return {kind, run:this.options.runId ?? 'run', challenge:binding.challengeId!, sessionID:binding.sessionID, execution:e, resource};
  }
}
