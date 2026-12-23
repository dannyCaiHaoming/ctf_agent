/**
 * recovery-critic 的唯讀消毒檢視。放在這裡是因為它只讀已發布物與已結算輸出、不改任何狀態，只需 ControlHost 的一小部分。
 */
import { WorkspaceRefused } from '../../workspace-tools.js';
import type { ControlHost } from '../host.js';
import { CRITIC_UNPUBLISHED_RESOURCE_HINT, CRITIC_SETTLED_READ_GENERIC_HINT, ControlDenied } from '../policy.js';
import { CRITIC_ARTIFACT_PAGE_BYTES, criticArtifactText, sanitizeCriticArtifactText } from '../projections.js';

type CriticHost = Pick<ControlHost, 'options' | 'publications' | 'outputSources' | 'publicationSnapshot' | 'jobs'>;

const CRITIC_BINARY_SUMMARY = 'binary artifact omitted for recovery-critic (read-only sanitized view)';
function refuseArtifactSource(): never { throw new WorkspaceRefused('artifact source'); }

/** Sanitized read-only view of any publication of this run's challenges. Binary content yields a fixed summary only, never bytes or a hex prefix. */
export async function readCriticArtifact(control: CriticHost, run: string, args: Record<string, unknown>) {
  if (control.options.budget.allowCriticSettledOutputRead === true) {
    // One refusal for every failure: the reply never tells an unknown ref from a foreign, unsettled or damaged one.
    try { return await readCriticOutput(control, run, args); }
    catch { throw new ControlDenied('artifact source', undefined, CRITIC_SETTLED_READ_GENERIC_HINT); }
  }
  if (Object.keys(args).some(k => k !== 'ref' && k !== 'cursor')) refuseArtifactSource();
  const cursor = args.cursor === undefined ? '0' : args.cursor;
  if (typeof cursor !== 'string' || !/^\d{1,15}$/.test(cursor)) return refuseArtifactSource();
  const allowedChallenges = new Set((control.options.challenges ?? []).map(c => c.id));
  const { bytes, record, challenge } = await control.publications.bytesForRun(run, args.ref, allowedChallenges).catch((error: unknown) => {
    // V9-3: only an http/job resource of this run and its loaded challenges gets the specific hint; every other ref keeps the generic refusal.
    const out = error instanceof WorkspaceRefused && error.code === 'artifact source' && typeof args.ref === 'string' ? control.outputSources.get(args.ref) : undefined;
    if (out && (out.source.kind === 'http' || out.source.kind === 'job') && out.source.run === run && allowedChallenges.has(out.source.challenge))
      throw new ControlDenied('artifact source', undefined, CRITIC_UNPUBLISHED_RESOURCE_HINT);
    throw error;
  });
  return { ...record, challenge, ...criticPage(control, bytes, cursor) };
}
/** V14 (opt-in): a published ref as before, or the output of a cleanly settled http/job call named together with its challenge. Any error means refused. */
async function readCriticOutput(control: CriticHost, run: string, args: Record<string, unknown>) {
  const { ref, cursor = '0', challenge, stream, ...unknown } = args;
  if (Object.keys(unknown).length || typeof ref !== 'string' || typeof cursor !== 'string' || !/^\d{1,15}$/.test(cursor)) return refuseArtifactSource();
  const allowedChallenges = new Set((control.options.challenges ?? []).map(c => c.id));
  if (control.publicationSnapshot().some(p => p.ref === ref)) {
    // A published ref is judged as a publication only: one that fails its integrity check never falls back to the live output.
    const published = await control.publications.bytesForRun(run, ref, allowedChallenges);
    if (stream !== undefined || (challenge !== undefined && challenge !== published.challenge)) refuseArtifactSource();
    return { ...published.record, challenge: published.challenge, ...criticPage(control, published.bytes, cursor) };
  }
  const out = control.outputSources.get(ref);
  if (typeof challenge !== 'string' || !allowedChallenges.has(challenge) || !out || out.source.run !== run || out.source.challenge !== challenge || !out.cleanlySettled) return refuseArtifactSource();
  let bytes: Buffer, originalComplete: boolean;
  if (out.source.kind === 'http') {
    if (stream !== undefined || out.bytes === undefined) return refuseArtifactSource();
    bytes = out.bytes; originalComplete = out.complete === true;
  } else if (out.source.kind === 'job') {
    if (stream !== 'stdout' && stream !== 'stderr') return refuseArtifactSource();
    const output = control.jobs.settledOutputSnapshot(out.source.sessionID, challenge, ref, stream);
    bytes = output.bytes; originalComplete = output.complete;
  } else return refuseArtifactSource();
  return { ref, challenge, published: false, sourceKind: out.source.kind, ...(stream !== undefined ? { stream } : {}), snapshotFixed: false, originalComplete, ...criticPage(control, bytes, cursor) };
}
function criticPage(control: Pick<ControlHost, 'options'>, bytes: Buffer, cursor: string) {
  const text = criticArtifactText(bytes);
  if (text === undefined) {
    if (cursor !== '0') refuseArtifactSource();
    return { encoding: 'summary', sanitized: true, binary: true, summary: CRITIC_BINARY_SUMMARY, offset: 0, nextCursor: null, done: true };
  }
  const cleaned = Buffer.from(sanitizeCriticArtifactText(text, control.options.experienceStore, control.options.redactions), 'utf8'), offset = Number(cursor);
  const continuation = (at: number) => at < cleaned.length && (cleaned[at]! & 0xc0) === 0x80;
  if (offset > cleaned.length || continuation(offset)) refuseArtifactSource();
  let end = Math.min(offset + CRITIC_ARTIFACT_PAGE_BYTES, cleaned.length);
  while (end > offset && continuation(end)) end--;
  return { encoding: 'utf8', sanitized: true, binary: false, data: cleaned.subarray(offset, end).toString('utf8'), cleanedBytes: cleaned.length,
    offset, nextCursor: end < cleaned.length ? String(end) : null, done: end === cleaned.length };
}
