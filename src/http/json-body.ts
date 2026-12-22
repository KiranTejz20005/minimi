import type { Context, Next } from "hono";

/**
 * Rejects a body that is not a JSON object with a 400, before any route reads it. (An unparsable body used to surface as
 * a 500 from whichever route forgot to guard its own `c.req.json()`.) An empty body is left to the route.
 */
export async function requireJsonObject(c: Context, next: Next): Promise<Response | void> {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method)) {
    const text = await c.req.text();
    if (text.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return c.json({ error: "The request body is not valid JSON." }, 400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Expected a JSON object." }, 400);
    }
  }
  return next();
}
