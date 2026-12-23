export function safeEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  for (const key of Object.keys(extra)) if (isSecretKey(key)) throw new Error(`secret-like environment key rejected: ${key}`);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: process.env.HOME ?? '/tmp',
    LANG: process.env.LANG ?? 'C.UTF-8',
    TZ: process.env.TZ ?? 'UTC',
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => !isSecretKey(key)))
  };
  for (const [key, value] of Object.entries(env)) {
    if (isSecretKey(key)) throw new Error(`secret-like environment key rejected: ${key}`);
    if (containsSecret(value)) throw new Error(`secret-like environment value rejected: ${key}`);
  }
  return env;
}

function isSecretKey(key: string): boolean {
  return /(?:secret|token|api[_-]?key|credential|password|platform)/i.test(key);
}

export function containsSecret(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === 'string') {
    return /(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|BEGIN [A-Z ]*PRIVATE KEY)/.test(value);
  }
  if (value && typeof value === 'object') return Object.values(value).some(item => containsSecret(item, depth + 1));
  return false;
}
