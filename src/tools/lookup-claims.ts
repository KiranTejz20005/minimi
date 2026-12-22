import type { Tool } from "@anthropic-ai/sdk/resources/messages/messages.mjs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { getClock } from "../clock.js";
import { Bm25Index, tokenize, wordingKey } from "../memory/bm25.js";
import { describeIssues, ToolInputError, type ToolDefinition } from "./types.js";

/** Called from src/tools/registry.ts. Reads schema.sql claims+turns; no writes. */
export const LOOKUP_CLAIMS_TOOL: Tool = {
  name: "lookup_claims",
  description:
    "Look up structured facts previously extracted from your answers (subject / attribute / value / as_of). Use before re-checking whether something from memory is still true, so you know exact claims to verify with web_search.",
  input_schema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Subject or keywords, e.g. 'Postgres hosting price'.",
      },
      limit: {
        type: "number",
        description: "Max claims (1-20). Default 10.",
      },
    },
    required: ["query"],
  },
};

/** Registry definition (src/tools/registry.ts). */
export const lookupClaimsTool: ToolDefinition<{ query: string; limit?: number }> = {
  name: "lookup_claims",
  title: "Claims lookup",
  category: "memory",
  schema: LOOKUP_CLAIMS_TOOL,
  effect: "read",
  actionLabel: "Lookup claims",
  needs: ["db"],
  label: (raw) => (raw && typeof raw === "object" && typeof (raw as { query?: unknown }).query === "string" ? (raw as { query: string }).query : "") || "lookup claims",
  validate: (raw) => {
    const p = inputSchema.safeParse(raw);
    if (!p.success) throw new ToolInputError(`invalid lookup_claims input (${describeIssues(p.error)})`);
    return p.data;
  },
  run: async (input, ctx) => {
    const res = runLookupClaims(ctx.db, input);
    return { content: res.xml, label: res.query, error: res.error };
  },
  errorContent: (_label, error) => `<claims error="${esc(error)}"/>`,
};

const inputSchema = z.object({
  query: z.string().min(1),
  limit: z.number().int().min(1).max(20).optional(),
});

export type LookupClaimsResult = {
  query: string;
  xml: string;
  ms: number;
  count: number;
  error?: string;
};

const MAX_SCANNED = 5000;

type ClaimRow = {
  subject: string;
  attribute: string;
  value: string;
  as_of: string;
  source_url: string | null;
  volatility: string;
  local_date: string;
  topic: string | null;
};

function hostOf(url: string | null): string {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, "").replace(/\./g, " ") : "";
  } catch {
    return "";
  }
}

export function runLookupClaims(db: DatabaseSync, raw: unknown): LookupClaimsResult {
  const t0 = getClock().now().getTime();
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      query: "",
      count: 0,
      ms: 0,
      error: "invalid lookup_claims input",
      xml: `<claims error="invalid lookup_claims input"/>`,
    };
  }
  const q = parsed.data.query.trim();
  const limit = parsed.data.limit ?? 10;
  // Ranked by how much of the query a claim covers, so "Postgres hosting prices" finds subject "Postgres" + attribute
  // "hosting price" and one extra word does not empty the result.
  const all = db
    .prepare(
      `SELECT c.subject, c.attribute, c.value, c.as_of, c.source_url, c.volatility, t.local_date, t.topic
       FROM claims c
       JOIN turns t ON t.id = c.turn_id
       WHERE t.status = 'ok'
       ORDER BY t.created_at DESC
       LIMIT ${MAX_SCANNED}`,
    )
    .all() as ClaimRow[];
  const terms = [...new Set(tokenize(q))];
  const docs = all.map((r) => `${r.subject} ${r.attribute} ${r.value} ${hostOf(r.source_url)}`);
  const index = new Bm25Index(docs);
  const topics = all.map((r) => new Set(tokenize(r.topic ?? "")));
  const lower = q.toLowerCase();
  const matches = all
    .map((r, i) => {
      const own = terms.filter((t) => index.has(i, t)).length;
      const viaTopic = terms.filter((t) => !index.has(i, t) && topics[i]!.has(t)).length;
      const literal = !terms.length && docs[i]!.toLowerCase().includes(lower);
      return { r, i, own, coverage: literal ? 1 : terms.length ? (own + viaTopic * 0.5) / terms.length : 0, score: index.score(terms, i) };
    })
    .filter((m) => m.coverage >= 0.5 && (m.own > 0 || !terms.length))
    .sort((a, b) => b.coverage - a.coverage || b.score - a.score || a.i - b.i); // ties: newest first
  // The same fact stated again later replaces the earlier value.
  const newest = new Set<string>();
  const superseded = new Set<ClaimRow>();
  for (const r of all) {
    const key = `${wordingKey(r.subject)}|${wordingKey(r.attribute)}`;
    if (newest.has(key)) superseded.add(r);
    else newest.add(key);
  }
  const rows = [...matches.filter((m) => !superseded.has(m.r)), ...matches.filter((m) => superseded.has(m.r))].slice(0, limit).map((m) => m.r);

  const lines = [`<claims query="${esc(q)}" count="${rows.length}" note="extracted from earlier answers by a model; what was said then, not verified facts">`];
  for (const r of rows) {
    lines.push(
      `<claim date="${esc(r.local_date)}" as_of="${esc(r.as_of)}" volatility="${esc(r.volatility)}"${superseded.has(r) ? ` superseded="true"` : ""}>`,
      `${esc(r.subject)} · ${esc(r.attribute)} = ${esc(r.value)}`,
      r.source_url ? `source: ${esc(r.source_url)}` : "",
      `</claim>`,
    );
  }
  lines.push(`</claims>`);
  return {
    query: q,
    count: rows.length,
    ms: getClock().now().getTime() - t0,
    xml: lines.filter(Boolean).join("\n"),
  };
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
