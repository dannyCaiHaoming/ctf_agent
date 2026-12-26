// JSON 序列化後 UTF-8 位元組的量測與安全截斷。

/** Single source of truth matching the tool result text of `apps/pi-extension/src/tool-flow.ts` (`JSON.stringify(result) ?? 'null'`). */
export function jsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? 'null', 'utf8');
}

function codePointUtf8Bytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function jsonEscapedCodePointBytes(cp: number): number {
  if (cp === 0x22 || cp === 0x5c || cp === 0x08 || cp === 0x0c || cp === 0x0a || cp === 0x0d || cp === 0x09) return 2;
  if (cp < 0x20) return 6;
  return codePointUtf8Bytes(cp);
}

/** Replaces lone UTF-16 surrogates with U+FFFD (same result as String#toWellFormed) without copying clean text. */
export function wellFormedString(text: string): string {
  let out = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    if (unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { i++; continue; }
    }
    out += `${text.slice(start, i)}\ufffd`;
    start = i + 1;
  }
  return start === 0 ? text : out + text.slice(start);
}

/**
 * Truncates `text` on Unicode code-point boundaries (never splitting UTF-8 sequences or surrogate pairs) and
 * normalizes lone surrogates to U+FFFD so the deserialized result is well-formed, while keeping
 * `Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxJsonBytes`. Scans only up to the byte budget.
 */
export function truncateStringToJsonUtf8Bytes(text: string, maxJsonBytes: number): string {
  if (!(maxJsonBytes >= 2)) return '';
  const budget = Number.isFinite(maxJsonBytes) ? Math.floor(maxJsonBytes) - 2 : Number.POSITIVE_INFINITY;
  let used = 0;
  let i = 0;
  const parts: string[] = [];
  while (i < text.length) {
    const unit = text.charCodeAt(i);
    let cp: number;
    let width = 1;
    let replacement: string | undefined;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((unit - 0xd800) << 10) + (next - 0xdc00);
        width = 2;
      } else {
        cp = 0xfffd;
        replacement = '\ufffd';
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      cp = 0xfffd;
      replacement = '\ufffd';
    } else {
      cp = unit;
    }
    const cost = jsonEscapedCodePointBytes(cp);
    if (used + cost > budget) break;
    used += cost;
    parts.push(replacement ?? text.slice(i, i + width));
    i += width;
  }
  return parts.join('');
}
