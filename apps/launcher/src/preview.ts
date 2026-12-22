export const PREVIEW_BYTES = 2048;

/** UTF-8 text of the first `maxBytes` when the prefix is valid UTF-8 without NUL; otherwise first 8 bytes in hex (or `empty`). */
export function previewTextOrHex(body: Buffer, options: { maxBytes?: number; empty?: string } = {}): string {
  const maxBytes = options.maxBytes ?? PREVIEW_BYTES;
  const empty = options.empty ?? 'empty';
  if (body.length === 0) return empty;
  let end = Math.min(body.length, maxBytes);
  // Trim a split trailing UTF-8 sequence only at an artificial `maxBytes` boundary; incomplete bytes at real EOF remain binary.
  if (body.length > maxBytes) {
    let i = end - 1;
    let cont = 0;
    while (i >= 0 && cont < 3 && (body[i]! & 0xc0) === 0x80) {
      cont++;
      i--;
    }
    if (i >= 0) {
      const lead = body[i]!;
      let expected = 0;
      if ((lead & 0x80) === 0) expected = 1;
      else if ((lead & 0xe0) === 0xc0) expected = 2;
      else if ((lead & 0xf0) === 0xe0) expected = 3;
      else if ((lead & 0xf8) === 0xf0) expected = 4;
      if (expected > 1 && end - i < expected) {
        const checkEnd = Math.min(body.length, i + expected);
        let splitValid = true;
        for (let k = end; k < checkEnd; k++) {
          if ((body[k]! & 0xc0) !== 0x80) { splitValid = false; break; }
        }
        if (splitValid) end = i;
      }
    }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(0, end));
    if (!text.includes('\0')) return text;
  } catch { /* binary */ }
  return body.subarray(0, 8).toString('hex');
}

/** Copies headers in order until their `name: value` lines exceed `maxBytes`; the rest is dropped and `truncated` set. */
export function capHeaders(raw: Record<string, string | string[] | undefined>, maxBytes: number): { headers: Record<string, string | string[]>; truncated: boolean } {
  const out: Record<string, string | string[]> = {};
  let size = 0;
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const line = `${name}: ${Array.isArray(value) ? value.join(', ') : value}`;
    size += Buffer.byteLength(line);
    if (size > maxBytes) return { headers: out, truncated: true };
    out[name] = value;
  }
  return { headers: out, truncated: false };
}
