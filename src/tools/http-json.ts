/**
 * Minimal, safe JSON fetch for tools that call a FIXED set of public, keyless APIs.
 * Unlike fetch_url this never takes a URL from the model: the host must be on the allowlist (also after a redirect), the
 * body is read with a byte cap, and the call has a deadline. No key, cookie or anything about the user is ever sent.
 */

const ALLOWED_HOSTS = new Set([
  "api.open-meteo.com",
  "geocoding-api.open-meteo.com",
  "air-quality-api.open-meteo.com",
  "archive-api.open-meteo.com",
  "api.frankfurter.dev",
  "api.coingecko.com",
  "api.dictionaryapi.dev",
  "api.crossref.org",
  "openlibrary.org",
  "hn.algolia.com",
  "api.stackexchange.com",
  "api.github.com",
  "registry.npmjs.org",
  "api.npmjs.org",
  "pypi.org",
  "api.osv.dev",
  "date.nager.at",
  "api.worldbank.org",
  "earthquake.usgs.gov",
  "archive.org",
]);
/** Wikipedia has one host per language. */
const WIKIPEDIA_HOST = /^[a-z]{2,3}(?:-[a-z]{2,8})?\.wikipedia\.org$/;
const MAX_BYTES = 300_000;
const MAX_REDIRECTS = 2;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type JsonRequest = {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  /** Sent as a JSON POST. */
  body?: unknown;
};

const allowed = (u: URL) => u.protocol === "https:" && !u.port && !u.username && (ALLOWED_HOSTS.has(u.hostname) || WIKIPEDIA_HOST.test(u.hostname));

export async function getJson<T>(url: string, signal?: AbortSignal, timeoutMs = 8_000): Promise<T> {
  return requestJson<T>(url, { signal, timeoutMs });
}

/** Resolves to undefined for an empty answer (HTTP 204). */
export async function requestJson<T>(url: string, req: JsonRequest = {}): Promise<T> {
  let u = new URL(url);
  if (!allowed(u)) throw new ApiError("that API host is not allowed");
  const maxBytes = req.maxBytes ?? MAX_BYTES;
  const deadline = AbortSignal.timeout(req.timeoutMs ?? 8_000);
  const signal = req.signal ? AbortSignal.any([req.signal, deadline]) : deadline;

  let res: Response;
  for (let hop = 0; ; hop++) {
    res = await fetch(u, {
      method: req.body === undefined ? "GET" : "POST",
      redirect: "manual",
      headers: { Accept: "application/json", "User-Agent": "MinimiAgent/1.0", ...(req.body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
      signal,
    });
    if (res.status < 300 || res.status >= 400) break;
    // Followed by hand (a renamed repository, say) so that every hop passes the allowlist.
    const to = res.headers.get("location");
    await res.body?.cancel().catch(() => {});
    if (!to || hop >= MAX_REDIRECTS || req.body !== undefined) throw new ApiError("the API redirected the request");
    u = new URL(to, u);
    if (!allowed(u)) throw new ApiError("the API redirected to a host that is not allowed");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ApiError(`HTTP ${res.status}`, res.status);
  }
  if (res.status === 204) return undefined as T;

  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new ApiError("response too large");
  const reader = res.body?.getReader();
  if (!reader) throw new ApiError("empty response");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ApiError("response too large");
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  } catch {
    throw new ApiError("the API returned something that is not JSON");
  }
}

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
