// 旗標／密鑰遮蔽與模型可見的工具參數摘要；progress/ 的最底層 helper。
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { PROGRESS_NOTE_CHALLENGE_MAX, type ToolArgumentSummary } from './types.js';

const FLAG = /\b(?:flag|ctf|picoctf|htb|ductf|uiuctf|csawctf|asis|hitcon|tjctf)\{[^}\r\n]{1,512}\}/gi;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
}

export function fingerprintJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function redactProgressText(value: string, redactions: readonly string[] = []): string {
  let result = value;
  for (const secret of [...redactions].filter(Boolean).sort((a, b) => b.length - a.length)) result = result.split(secret).join('<redacted>');
  return result.replace(FLAG, '<redacted-flag>');
}

export function shortText(value: unknown, redactions: readonly string[], max = 500): string {
  return redactProgressText(String(value ?? ''), redactions).slice(0, max);
}

export function safeString(value: unknown, redactions: readonly string[]): string | undefined {
  return typeof value === 'string' ? shortText(value, redactions) : undefined;
}

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function cleanUrl(value: unknown, redactions: readonly string[]): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return shortText(url.toString(), redactions);
  } catch {
    return shortText(value.split(/[?#]/, 1)[0], redactions);
  }
}

/** V22 §4.5：摘要在語義校驗前寫入，所以只放行封閉值；省略為預設的 http，非物件的 args 讀不出 protocol，記 unknown。 */
function callbackProtocol(rawArgs: unknown): 'http' | 'tcp' | 'unknown' {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs === undefined ? 'http' : 'unknown';
  const { protocol } = rawArgs as Record<string, unknown>;
  if (protocol === undefined) return 'http';
  return protocol === 'http' || protocol === 'tcp' ? protocol : 'unknown';
}

/** A deliberately small, model-visible projection: bodies and values never leave the raw evidence store. */
export function summarizeToolArgs(tool: string, rawArgs: unknown, redactions: readonly string[] = []): ToolArgumentSummary {
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  let summary: Record<string, unknown>;
  const safeInt = (value: unknown) => Number.isSafeInteger(value) ? value as number : null;
  switch (tool) {
    case 'workspace.list': summary = { path: safeString(args.path, redactions) ?? null }; break;
    case 'workspace.read': summary = { path: safeString(args.path, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'workspace.search': summary = { path: safeString(args.path, redactions) ?? null, patternBytes: typeof args.needle === 'string' ? Buffer.byteLength(args.needle) : null }; break;
    case 'workspace.write': summary = { path: safeString(args.path, redactions), contentBytes: typeof args.content === 'string' ? Buffer.byteLength(args.content) : null, encoding: args.encoding ?? 'utf8' }; break;
    case 'http.request': {
      const headers = object(args.headers);
      summary = { method: typeof args.method === 'string' ? args.method : 'GET', url: cleanUrl(args.url, redactions),
        headerNames: Object.keys(headers).map(name => shortText(name, redactions, 100)).sort(), bodyBytes: typeof args.body === 'string' ? Buffer.byteLength(args.body) : typeof args.body_base64 === 'string' ? Buffer.byteLength(args.body_base64, 'base64') : 0,
        ...(typeof args.body_path === 'string' ? { bodyPath: safeString(args.body_path, redactions) } : {}),
        // V12-1: the two pacing integers only; any other value is null and never echoed.
        ...(args.body_pacing !== undefined ? { bodyPacing: { chunkBytes: safeInt(object(args.body_pacing).chunk_bytes), intervalMs: safeInt(object(args.body_pacing).interval_ms) } } : {}) };
      break;
    }
    case 'job.run': {
      const argv = Array.isArray(args.argv) ? args.argv : [];
      summary = { executable: typeof argv[0] === 'string' ? shortText(basename(argv[0]), redactions, 100) : null, argvCount: argv.length,
        timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : null, preparation: safeString(args.preparation, redactions) ?? null };
      break;
    }
    case 'job.read': summary = { job: safeString(args.job, redactions), stream: safeString(args.stream, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'job.cancel': summary = { job: safeString(args.job, redactions) }; break;
    case 'callback.create': summary = { protocol: callbackProtocol(rawArgs), labelPresent: typeof args.label === 'string' && args.label.trim().length > 0 }; break;
    case 'callback.poll': summary = { channel: safeString(args.channel, redactions), cursorPresent: args.cursor !== undefined, limit: typeof args.limit === 'number' ? args.limit : null, waitMs: typeof args.wait_ms === 'number' ? args.wait_ms : 0 }; break;
    case 'callback.close': summary = { channel: safeString(args.channel, redactions) }; break;
    case 'artifact.publish': summary = { source: safeString(args.source, redactions), path: safeString(args.path, redactions) ?? null,
      job: safeString(args.job, redactions) ?? null, stream: safeString(args.stream, redactions) ?? null, resource: safeString(args.resource, redactions) ?? null }; break;
    case 'artifact.read': summary = { ref: safeString(args.ref, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'package.publish': {
      const candidate = object(args.candidate), argv = Array.isArray(args.argv) ? args.argv : [], files = Array.isArray(args.files) ? args.files : [];
      summary = { candidateRef: safeString(candidate.ref, redactions), fileCount: files.length,
        executable: typeof argv[0] === 'string' ? shortText(basename(argv[0]), redactions, 100) : null, argvCount: argv.length };
      break;
    }
    case 'package.read': summary = { version: safeString(args.version, redactions), component: safeString(args.component, redactions), pathPresent: args.path !== undefined, cursorPresent: args.cursor !== undefined }; break;
    case 'package.prepare': summary = {}; break;
    case 'verification.report': summary = { judgment: safeString(args.judgment, redactions), mode: safeString(args.mode, redactions),
      evidenceCount: Array.isArray(args.evidence) ? args.evidence.length : 0, issueCount: Array.isArray(args.issues) ? args.issues.length : 0 }; break;
    case 'verification.read': summary = { challenge: safeString(args.challenge, redactions), version: safeString(args.version, redactions), result: safeString(args.result, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'completion.request': summary = { challenge: safeString(args.challenge, redactions), version: safeString(args.version, redactions), result: safeString(args.result, redactions) }; break;
    case 'challenge.assign': summary = { role: safeString(args.role, redactions), challenge: safeString(args.challenge, redactions), version: safeString(args.version, redactions) ?? null, ...(Array.isArray(args.focus_ids) ? { focusIdsCount: args.focus_ids.length } : {}) }; break;
    case 'challenge.unassign': summary = { role: safeString(args.role, redactions) }; break;
    case 'challenge.list': summary = {}; break;
    case 'challenge.read': summary = { id: safeString(args.id, redactions), path: safeString(args.path, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'task.stop': summary = { taskId: safeString(args.task_id, redactions) }; break;
    case 'progress.read': summary = { limit: typeof args.limit === 'number' ? args.limit : null }; break;
    case 'progress.note': summary = { stage: safeString(args.stage, redactions), route: safeString(args.route, redactions),
      capabilityGap: safeString(object(args.capabilityGap).kind, redactions) ?? null,
      ...(typeof args.challenge === 'string' ? { challenge: shortText(args.challenge, redactions, PROGRESS_NOTE_CHALLENGE_MAX) } : {}),
      ...(Array.isArray(args.reviewed_ids) ? { reviewedIdsCount: args.reviewed_ids.length } : {}),
      ...(Array.isArray(args.required_checks) ? { requiredChecksCount: args.required_checks.length } : {}),
      ...(typeof args.skip_review_reason === 'string' ? { skipReviewReason: true } : {}) }; break;
    default: summary = { argumentNames: Object.keys(args).sort().map(name => shortText(name, redactions, 100)) };
  }
  return { summary, fingerprint: fingerprintJson({ tool, args: rawArgs }) };
}
