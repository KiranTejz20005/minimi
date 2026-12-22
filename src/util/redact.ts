/** Secrets that must not reach traces, logs or stored tool results. Shapes only: ordinary text and ids are left alone. */
const SECRETS: [RegExp, string][] = [
  [/\b(?:sk|nvapi|tvly|pk|rk)-[A-Za-z0-9_-]{8,}/gi, "[redacted]"],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{6,}/gi, "[redacted]"],
  [/\b(?:ghp|gho|ghs|github_pat|glpat|xox[abprs])[_-][A-Za-z0-9_-]{10,}/gi, "[redacted]"],
  [/\bAKIA[0-9A-Z]{12,}\b/g, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g, "[redacted]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]"],
  [/([?&](?:api[_-]?key|key|token|access[_-]?token|auth|secret|password|signature|sig)=)[^&\s"'<>]+/gi, "$1[redacted]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, "$1[redacted]"],
  [/\b((?:password|passwd|passphrase|api[ _-]?key|secret[ _-]?key|access[ _-]?token)["']?\s*[:=]\s*["']?)(?!\[redacted)[^\s"',;<>]{4,}/gi, "$1[redacted]"],
];

const SECRET_KEY = /^(?:password|passwd|passphrase|api[ _-]?key|secret|secret[ _-]?key|access[ _-]?token|authorization)$/i;

/** redactSecrets on every string of a value. Do this before JSON.stringify: afterwards, escaping breaks the patterns and they break the JSON. */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) && typeof v === "string" ? "[redacted]" : redactDeep(v)]));
  }
  return value;
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, to] of SECRETS) out = out.replace(re, to);
  return out;
}
