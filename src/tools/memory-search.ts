import type { Tool } from "@anthropic-ai/sdk/resources/messages/messages.mjs";
import { z } from "zod";
import { tokenize } from "../memory/bm25.js";
import { topicTerms } from "../memory/relevance.js";
import { MemoryStore } from "../memory/store.js";
import { searchTurns } from "../memory/turn-index.js";
import { describeIssues, ToolInputError, type ToolDefinition } from "./types.js";
import { getClock } from "../clock.js";

/** Called from src/tools/registry.ts. Reads turns via MemoryStore (schema.sql turns/messages); no writes. The model-invoked complement of the automatic <memory> recall. */
export const MEMORY_SEARCH_TOOL: Tool = {
  name: "memory_search",
  description:
    "Search the user's earlier conversations stored in this app (not the live web). Use when they refer to something said, made or decided with you before and it is not shown in <memory> or above, however they phrase it; also for their own details (their dentist, their plans). For a whole day or week, give date and end_date and leave query out. Try other words for the topic if the first search finds nothing. Not for current facts.",
  input_schema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Topic keywords as the earlier chat would have worded them, 2-12 words, with synonyms if unsure. Optional when date is given.",
      },
      date: {
        type: "string",
        description: "Optional YYYY-MM-DD: only that local calendar day, or the first day of a range with end_date.",
      },
      end_date: {
        type: "string",
        description: "Optional YYYY-MM-DD: last day of the range that starts at date.",
      },
      limit: {
        type: "number",
        description: "Max results (1-8). Default 5.",
      },
    },
    required: [],
  },
};

/** Registry definition (src/tools/registry.ts). */
export const memorySearchTool: ToolDefinition<{ query: string; date?: string; end_date?: string; limit?: number }> = {
  name: "memory_search",
  title: "Memory search",
  category: "memory",
  schema: MEMORY_SEARCH_TOOL,
  effect: "read",
  actionLabel: "Memory search",
  needs: ["db"],
  label: (raw) => (raw && typeof raw === "object" && typeof (raw as { query?: unknown }).query === "string" ? (raw as { query: string }).query : "") || "memory search",
  validate: (raw) => {
    const p = inputSchema.safeParse(raw);
    if (!p.success) throw new ToolInputError(`invalid memory_search input (${describeIssues(p.error)})`);
    return p.data;
  },
  run: async (input, ctx) => {
    const res = runMemorySearch(ctx.store ?? new MemoryStore(ctx.db), input, {
      excludeTurnIds: ctx.excludeTurnIds ?? (ctx.turnId ? [ctx.turnId] : []),
    });
    return { content: res.xml, label: res.query, error: res.error };
  },
  errorContent: (_label, error) => `<memory_results error="${esc(error)}"/>`,
};

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const inputSchema = z
  .object({
    query: z.string().max(500).default(""),
    date: day.optional(),
    end_date: day.optional(),
    limit: z.number().int().min(1).max(8).optional(),
  })
  .refine((v) => v.query.trim() || v.date, { message: "give a query or a date", path: ["query"] })
  .refine((v) => !v.end_date || (v.date && v.date <= v.end_date), { message: "needs date, on or before end_date", path: ["end_date"] });

export type MemorySearchResult = {
  query: string;
  xml: string;
  ms: number;
  count: number;
  /** Turns returned, best first. */
  ids?: string[];
  error?: string;
};

export function runMemorySearch(
  store: MemoryStore,
  raw: unknown,
  opts: { excludeTurnIds?: readonly string[]; statementsOnly?: boolean } = {},
): MemorySearchResult {
  const t0 = getClock().now().getTime();
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      query: "",
      count: 0,
      ms: 0,
      error: "invalid memory_search input",
      xml: `<memory_results error="invalid memory_search input"/>`,
    };
  }
  const { query, date } = parsed.data;
  const end = parsed.data.end_date ?? date;
  const limit = parsed.data.limit ?? 5;
  const byDate = !!date && !topicTerms(query).length;
  const find = (minConfidence: number, max: number) => searchTurns(store.db, {
    query,
    allWords: true,
    ...(date ? { start: date, end } : {}),
    excludeTurnIds: opts.excludeTurnIds,
    // Facts the user told us ("my favorite color is blue"), not their questions or our earlier "no record" replies.
    statementsOnly: opts.statementsOnly,
    minConfidence,
    limit: max,
    now: getClock().now(),
  });
  let hits = byDate ? [] : find(opts.statementsOnly ? 0.5 : 0.34, limit);
  // Unlike automatic recall, the model asked and can judge: show the nearest few, labelled, rather than hide them.
  const weak = !byDate && !hits.length && !opts.statementsOnly;
  if (weak) hits = find(0.05, Math.min(3, limit));
  const rows = store.turnsByIds(hits.map((h) => h.id));
  const inWindow = byDate ? store.turnsInDateRange(date, end!).filter((t) => !opts.excludeTurnIds?.includes(t.id)) : [];
  const ranked = byDate
    ? inWindow.slice(0, limit).map((t) => ({ t, score: 1 }))
    : hits.flatMap((h) => (rows.has(h.id) ? [{ t: rows.get(h.id)!, score: h.confidence }] : []));

  const lines = [
    `<memory_results query="${esc(query)}" count="${ranked.length}" note="past conversations, not live facts${weak && ranked.length ? "; WEAK matches only: probably not what the user means, ignore them unless one clearly is" : ""}">`,
  ];
  for (const { t, score } of ranked) {
    const q = clip(t.user_question, 240);
    const a = passage(t.assistant_answer ?? "", query, 700);
    lines.push(
      `<turn id="${esc(t.id)}" date="${esc(t.local_date)}" match="${score.toFixed(2)}">`,
      `Q: ${esc(q)}`,
      a ? `A: ${esc(a)}` : "",
      `</turn>`,
    );
  }
  // A busy range: name the rest so the model knows what it can ask for.
  for (const t of inWindow.slice(limit, limit + 25)) lines.push(`<also id="${esc(t.id)}" date="${esc(t.local_date)}">${esc(clip(t.user_question, 120))}</also>`);
  lines.push(`</memory_results>`);
  return {
    query,
    count: ranked.length,
    ids: ranked.map((r) => r.t.id),
    ms: getClock().now().getTime() - t0,
    xml: lines.filter(Boolean).join("\n"),
  };
}

/** The part of a long answer that is about the query, not just its opening. */
export function passage(answer: string, query: string, max: number): string {
  const flat = answer.replace(/[ \t]+/g, " ").trim();
  if (flat.length <= max) return clip(flat, max);
  const want = new Set(topicTerms(query));
  const parts = flat.split(/\n+|(?<=[.!?।])\s+/).map((p) => p.trim()).filter(Boolean);
  const hits = parts.map((p) => tokenize(p).filter((t) => want.has(t)).length);
  let start = 0;
  let best = -1;
  for (let i = 0; i < parts.length; i++) {
    let len = 0;
    let score = 0;
    for (let j = i; j < parts.length && len + parts[j]!.length <= max; j++) {
      len += parts[j]!.length + 1;
      score += hits[j]!;
    }
    if (score > best) (best = score), (start = i);
  }
  const text = parts.slice(best > 0 ? start : 0).join(" ");
  return `${best > 0 && start > 0 ? "…" : ""}${clip(text, max)}`;
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
