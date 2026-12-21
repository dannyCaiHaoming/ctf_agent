import { clipChars } from './projection-text.js';
/** V4 §2.2: hard byte cap of the serialized verification_target block. */
export const VERIFIER_TARGET_MAX_BYTES = 4096;
const VERIFIER_PREVIEW_MAX_BYTES = 512;
export interface VerificationTarget {
  package_version: string;
  preparation: { handle: string; inputs_dir: string; manifest_path: string; candidate_path: string };
  candidate: { size: number; sha256: string; encoding: 'utf8' | 'binary'; preview: string | null; preview_truncated?: true };
  extraction: string | null;
  premises: string[];
  proposed_argv: string[];
  argv_omitted?: number;
  files: { path: string; purpose: string; size: number; sha256: string }[];
  files_omitted?: number;
}
/** Text preview only for NUL-free strict UTF-8 candidates, cut at a code point boundary within 512 bytes. */
export function candidatePreview(bytes: Buffer, clean: (text: string) => string): Pick<VerificationTarget['candidate'], 'encoding' | 'preview' | 'preview_truncated'> {
  if (bytes.includes(0x00)) return { encoding: 'binary', preview: null };
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return { encoding: 'binary', preview: null }; }
  let out = '', used = 0;
  for (const ch of text) { const n = Buffer.byteLength(ch, 'utf8'); if (used + n > VERIFIER_PREVIEW_MAX_BYTES) break; out += ch; used += n; }
  return { encoding: 'utf8', preview: clean(out), ...(used < bytes.length ? { preview_truncated: true as const } : {}) };
}
/**
 * V4 §2.2 deterministic fit to VERIFIER_TARGET_MAX_BYTES: premises (clip to 256 chars, then drop from the tail), extraction (128 chars, then null),
 * candidate preview (null), proposed_argv (64 chars each, then drop from the tail with argv_omitted), files (drop from the tail with files_omitted).
 */
export function fitVerificationTarget(input: VerificationTarget): VerificationTarget {
  const t: VerificationTarget = structuredClone(input);
  const size = () => Buffer.byteLength(JSON.stringify(t), 'utf8');
  const fits = () => size() <= VERIFIER_TARGET_MAX_BYTES;
  if (fits()) return t;
  t.premises = t.premises.map(p => clipChars(p, 256));
  while (!fits() && t.premises.length) t.premises.pop();
  if (fits()) return t;
  if (t.extraction !== null) { t.extraction = clipChars(t.extraction, 128); if (!fits()) t.extraction = null; }
  if (fits()) return t;
  if (t.candidate.preview !== null) { t.candidate.preview = null; t.candidate.preview_truncated = true; }
  if (fits()) return t;
  t.proposed_argv = t.proposed_argv.map(a => clipChars(a, 64));
  let argvOmitted = t.argv_omitted ?? 0;
  while (!fits() && t.proposed_argv.length) { t.proposed_argv.pop(); t.argv_omitted = ++argvOmitted; }
  let filesOmitted = t.files_omitted ?? 0;
  while (!fits() && t.files.length) { t.files.pop(); t.files_omitted = ++filesOmitted; }
  return t;
}
