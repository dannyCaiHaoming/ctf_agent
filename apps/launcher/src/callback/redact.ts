// UTF-8 截斷與秘密遮蔽。
// 純函式，backend 與 CallbackManager 共用，故放在兩者之下。

export function capUtf8(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) return value;
  return new TextDecoder().decode(buf.subarray(0, maxBytes));
}

export function redactString(value: string, sortedSecrets: readonly string[]): string {
  let out = value;
  for (const secret of sortedSecrets) {
    if (secret) out = out.split(secret).join('<redacted>');
  }
  return out;
}

export function redactBytes(bytes: Buffer, sortedSecrets: readonly string[]): Buffer {
  if (!bytes.length || !sortedSecrets.length) return bytes;
  const needles = sortedSecrets.map(s => Buffer.from(s, 'utf8')).filter(b => b.length > 0);
  if (!needles.length) return bytes;
  const replacement = Buffer.from('<redacted>', 'utf8');
  let current = bytes;
  for (const needle of needles) {
    if (!current.includes(needle)) continue;
    const parts: Buffer[] = [];
    let offset = 0;
    while (offset < current.length) {
      const idx = current.indexOf(needle, offset);
      if (idx === -1) { parts.push(current.subarray(offset)); break; }
      if (idx > offset) parts.push(current.subarray(offset, idx));
      parts.push(replacement);
      offset = idx + needle.length;
    }
    current = Buffer.concat(parts);
  }
  return current;
}

export function redactHeaders(headers: Record<string, string | string[]>, sortedSecrets: readonly string[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[redactString(name, sortedSecrets)] = Array.isArray(value)
      ? value.map(v => redactString(v, sortedSecrets))
      : redactString(value, sortedSecrets);
  }
  return out;
}
