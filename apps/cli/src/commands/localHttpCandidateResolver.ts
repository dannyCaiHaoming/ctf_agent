import type { ArtifactStore } from '@ctf/artifacts';
import { ImmutableArtifactRefSchema, type ChallengeId, type DependencyVersion, type ImmutableArtifactRef, type LeaseId, type TaskId } from '@ctf/contracts';
import { Coordinator, PlatformService } from '@ctf/platform';
import type { ToolRuntime, RuntimeOwner } from '@ctf/runtime';
import type { StateStore } from '@ctf/state';
import { CanonicalExecutionReceiptRegistry, IndependentVerificationService, SolutionEngineeringService,
  VerifiedCoordinator, DurableJobWatchService, type CandidateForVerification,
  type CandidateResolution, type EngineeringPackage, type VerifierTaskContext } from '@ctf/supervisor';
import type { ResponsibilityRegistry } from '@ctf/supervisor';
import { LocalFlagOracle } from '@ctf/local-oracle';
import type { WebCandidateRegistration } from './openCodeTask.js';

/** Host-owned GET replay, independent verification, and local-oracle submission for one authorized target. */
export function createLocalHttpCandidateResolver(input: {
  artifacts: ArtifactStore; state: StateStore; runtime: ToolRuntime; registry: ResponsibilityRegistry;
  owner: RuntimeOwner & { taskId: string }; challengeId: ChallengeId; runId: string; deadline: string;
  targetOrigin: string; flag: string;
}) {
  const receipts = new CanonicalExecutionReceiptRegistry();
  const verifier = new IndependentVerificationService(input.artifacts, input.registry, { makeTask: task => ({
    run_id: input.runId as never, challenge_id: task.challengeId as never, task_id: task.taskId as never,
    attempt_id: task.attemptId as never, responsibility_set: ['verification'],
    lease: { lease_id: task.leaseId as never, expires_at: task.expiresAt }
  }) as never }, ref => receipts.has(ref));
  const coordinator = new VerifiedCoordinator(new Coordinator(new PlatformService(input.state, new LocalFlagOracle(input.flag)), input.runId as never), verifier);
  const engineeringService = new SolutionEngineeringService(input.artifacts);

  return async (request: WebCandidateRegistration): Promise<CandidateResolution> => {
    request.control.signal.throwIfAborted();
    const url = new URL(request.request.url);
    if (url.origin !== input.targetOrigin) throw new Error('candidate HTTP evidence is outside the authorized local target');
    if (request.request.method !== 'GET') return { status: 'inconclusive', authoritative: false,
      detail: 'candidate is held: safe independent replay has not been established for this non-GET request' };
    const candidateBytes = Buffer.from(request.value, 'utf8');
    const body = await input.artifacts.read(request.responseBodyRef);
    if (!body.equals(request.responseBody) || !body.includes(candidateBytes)) throw new Error('candidate bytes are not bound to the complete immutable HTTP response');
    if (!request.evidenceRefs.some(ref => sameRef(ref, request.responseBodyRef))) throw new Error('candidate evidence omits the complete HTTP response body');
    const wrapperRef = request.evidenceRefs.find(ref => !sameRef(ref, request.responseBodyRef));
    if (!wrapperRef) throw new Error('candidate evidence omits the canonical HTTP response wrapper');
    const wrapper = JSON.parse((await input.artifacts.read(wrapperRef)).toString('utf8')) as Record<string, unknown>;
    const bodyRef = wrapper.body_ref as Record<string, unknown> | undefined;
    if (wrapper.url !== request.request.url || wrapper.method !== 'GET' || wrapper.status !== request.status ||
      wrapper.complete !== true || wrapper.body_size !== request.responseBodyRef.size ||
      bodyRef?.hash !== request.responseBodyRef.hash || bodyRef.size !== request.responseBodyRef.size) {
      throw new Error('candidate request or response differs from the canonical HTTP evidence');
    }

    const candidate: CandidateForVerification = { candidateId: request.candidateId, revision: 1, value: request.value,
      valueRef: request.valueRef, evidenceRefs: request.evidenceRefs, challengeId: input.challengeId, generation: 1 };
    const dependencyVersions: DependencyVersion[] = [{ output_id: `node-runtime-${process.version}`, revision: 1 },
      ...request.evidenceRefs.map((ref, index) => ({ output_id: `candidate-http-evidence-${index}-${ref.hash.slice(0, 12)}`, revision: 1 }))];
    const script = replayScript(url.toString(), request.value);
    const scriptRef = await input.artifacts.publish(Buffer.from(script));
    const plan = { command: [process.execPath, scriptRef.path], scriptRef, inputRefs: [...request.evidenceRefs], dependencyVersions,
      extractionRule: 'independent same-origin GET replay; the complete response must contain the exact candidate bytes' };

    request.control.admit('engineering'); request.stageEvent('engineering', 'started');
    let engineering: EngineeringPackage | undefined;
    try {
      const published = await engineeringService.publish(candidate, plan);
      if ('required' in published) throw new Error('candidate engineering package was not published');
      engineering = published;
      request.control.signal.throwIfAborted();
      request.stageEvent('engineering', 'completed');
    } catch (error) { request.stageEvent('engineering', 'failed'); throw error; }

    request.control.admit('verification'); request.stageEvent('verification', 'started');
    const verifierContext = verifier.createTaskContext(candidate);
    const verifierOwner = { sessionId: verifierContext.sessionId, leaseId: verifierContext.leaseId };
    input.runtime.registerTaskLease({ ...verifierOwner, taskId: verifierContext.taskId, expiresAt: verifierContext.expiresAt });
    let replayId: string | undefined;
    try {
      request.control.admit('verification_replay');
      const immutableScript = await input.artifacts.read(engineering.scriptRef);
      if (!immutableScript.equals(Buffer.from(script)) || engineering.command[0] !== process.execPath || engineering.command[1] !== engineering.scriptRef.path) {
        throw new Error('immutable verification script differs from the host-built procedure');
      }
      const workspace = input.runtime.workspace(verifierContext.taskId).path;
      const replay = await input.runtime.jobStart({ taskId: verifierContext.taskId, owner: verifierOwner, cwd: workspace,
        command: [...engineering.command], timeoutMs: Math.max(1, Math.min(5000, Date.parse(request.control.deadline) - Date.now())),
        maxRetainedBytes: 1024 * 1024 });
      replayId = replay.id;
      const watches = new DurableJobWatchService(input.runtime, input.state);
      try {
        await watches.watch({ jobId: replay.id, taskId: verifierContext.taskId, experimentId: `verification-${request.candidateId}`,
          cursor: 0, continuationRef: `verification-replay:${request.candidateId}:${replay.id}`,
          deadline: request.control.deadline, owner: verifierOwner });
        const onAbort = () => { void input.runtime.jobCancel(replay.id, 'cancelled', verifierOwner).catch(() => undefined); };
        request.control.signal.addEventListener('abort', onAbort, { once: true });
        try {
          const terminal = await watches.awaitContinuation(replay.id, verifierOwner);
          if (request.control.signal.aborted) throw new Error('verification replay cancelled by shared run deadline');
          if (terminal.terminalState !== 'completed') throw new Error(`independent HTTP replay ended ${terminal.terminalState}`);
          watches.claimContinuation(replay.id); input.state.markOutboxDelivered(terminal.terminalEventId!);
        } finally { request.control.signal.removeEventListener('abort', onAbort); }
      } finally { watches.dispose(); }
      const job = input.runtime.jobStatus(replay.id, verifierOwner);
      if (!job || job.status !== 'completed' || job.exitCode !== 0) {
        request.stageEvent('verification', 'failed');
        return { status: 'inconclusive', authoritative: true,
          detail: 'independent GET replay did not reproduce the candidate; no oracle submission was made',
          verification: { id: `verification-replay-${request.candidateId}`, status: 'rejected', candidateHash: request.valueRef.hash, generation: 1, current: true } };
      }
      const receiptRef = await receipts.issue({ artifacts: input.artifacts, runtime: input.runtime, jobId: replay.id,
        owner: verifierOwner, mode: 'replay', engineering, generation: 1 });
      const verification = await verifier.verify({ candidate, engineering, evidence: { executionReceiptRef: receiptRef },
        currentDependencyVersions: dependencyVersions, currentGeneration: 1, signal: request.control.signal,
        verifierContext, runDeadline: request.control.deadline });
      request.control.signal.throwIfAborted();
      request.stageEvent('verification', 'completed');
      if (verification.status !== 'verified') return { status: 'inconclusive', authoritative: true,
        detail: `candidate held because independent verification is ${verification.status}; no oracle submission was made`,
        evidence_refs: request.evidenceRefs, verification: { id: verification.id, status: verification.status,
          candidateHash: verification.candidateHash, generation: verification.generation, current: false } };

      const current = { dependencyVersions, generation: 1, unknownAffectedEffect: input.state.effectsFor({ challengeId: input.challengeId })
        .some(effect => effect.state === 'dispatching' || effect.state === 'unknown') };
      let submission;
      try {
        submission = await coordinator.submitCandidate({ candidateValue: request.value, candidate, engineering,
          verificationId: verification.id, currentDependencyVersions: current.dependencyVersions, currentGeneration: current.generation,
          unknownAffectedEffect: current.unknownAffectedEffect, challengeId: input.challengeId,
          task: input.owner.taskId as TaskId, lease: input.owner.leaseId as LeaseId, generation: 1,
          budget: request.control.remaining(), deadline: request.control.deadline,
          beforeDispatch: () => { request.control.admit('oracle_submit'); } });
      } catch (error) { request.stageEvent('oracle_submit', 'failed'); throw error; }
      const next = verifier.recordOracleOutcome(verification.id, submission.businessOutcome, submission.result.completed === true);
      request.stageEvent('oracle_submit', 'completed');
      const shared = { detail: next.nextAction, evidence_refs: [...request.evidenceRefs, ...verification.evidenceRefs.map(ref => ImmutableArtifactRefSchema.parse({
        hash: ref.hash, size: ref.size, path: ref.path }))],
        verification: { id: verification.id, status: verification.status, candidateHash: verification.candidateHash,
          generation: verification.generation, current: true },
        ...(submission.effectId ? { submit_effect_id: submission.effectId } : {}),
        ...(submission.result.correctFlagCount === undefined ? {} : { correct_flag_count: submission.result.correctFlagCount }),
        ...(submission.result.totalFlagCount === undefined ? {} : { total_flag_count: submission.result.totalFlagCount }),
        ...(submission.result.matchedSlot === undefined ? {} : { matched_slot: submission.result.matchedSlot }),
        ...(submission.result.completed === undefined ? {} : { completed: submission.result.completed }) };
      if (!submission.result.authoritative) return { status: 'inconclusive', authoritative: false, ...shared };
      if (submission.businessOutcome === 'rejected') return { status: 'rejected', authoritative: true, ...shared };
      if ((submission.businessOutcome === 'accepted' || submission.businessOutcome === 'duplicate') && submission.result.completed === true) {
        return { status: 'accepted', authoritative: true, ...shared, completed: true };
      }
      return { status: 'inconclusive', authoritative: true, ...shared };
    } catch (error) { request.stageEvent('verification', 'failed'); throw error; }
    finally {
      if (replayId && input.runtime.jobStatus(replayId, verifierOwner)?.status === 'running') {
        await input.runtime.jobCancel(replayId, 'cancelled', verifierOwner);
      }
      input.runtime.revokeTaskLease(verifierOwner);
    }
  };
}

function replayScript(url: string, candidate: string): string {
  return `void (async () => {\n` +
    `  const response = await fetch(${JSON.stringify(url)}, { method: 'GET', redirect: 'error' });\n` +
    `  if (!response.ok) process.exit(21);\n` +
    `  const bytes = Buffer.from(await response.arrayBuffer());\n` +
    `  const expected = Buffer.from(${JSON.stringify(candidate)}, 'utf8');\n` +
    `  if (!bytes.includes(expected)) process.exit(23);\n` +
    `  process.stdout.write(expected);\n` +
    `})().catch(() => process.exit(22));\n`;
}

function sameRef(a: ImmutableArtifactRef, b: ImmutableArtifactRef): boolean {
  return a.hash === b.hash && a.size === b.size && a.path === b.path;
}
