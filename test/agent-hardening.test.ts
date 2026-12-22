/** Loop, dispatcher, provider-adapter and retrieval-tool regressions. */
import { answer, freshDb, scriptedLlm, tools, turn, use } from "./helpers/integration.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgentLoop } from "../src/agent/loop.js";
import { buildContext, droppedHistory } from "../src/agent/context.js";
import { selectText } from "../src/tools/fetch-url.js";
import { htmlToText, extractHtml } from "../src/tools/html-extract.js";
import { runLookupClaims } from "../src/tools/lookup-claims.js";
import { latestNewsTool } from "../src/tools/latest-news.js";
import { passage } from "../src/tools/memory-search.js";
import { registerTool, unregisterTool, executeToolCall } from "../src/tools/registry.js";
import type { ToolContext, ToolDefinition } from "../src/tools/types.js";
import { SearchRunner, TurnCitationRegistry } from "../src/search/tool.js";
import type { SearchProvider } from "../src/search/types.js";
import { rankBm25, tokenize } from "../src/memory/bm25.js";
import { insertTurnAt } from "../src/memory/store.js";
import { renderSummaryBlock, updateSummary } from "../src/memory/summary.js";
import { createOpenAILlm } from "../src/llm/openai.js";
import { estimateCostUsd } from "../src/llm/pricing.js";
import type { LLM, LLMEvent } from "../src/llm/types.js";
import { redactDeep, redactSecrets } from "../src/util/redact.js";
import { getClock } from "../src/clock.js";

const user = [{ role: "user" as const, content: "q" }];
const base = { system: [{ type: "text" as const, text: "s" }], messages: user, model: "m" };
const ctx = (extra: Partial<ToolContext> = {}): ToolContext => ({ db: freshDb(), registry: new TurnCitationRegistry(), counts: {}, ...extra });
const say = (text: string): LLMEvent[] => [{ type: "text_delta", text }, { type: "done", stopReason: "end_turn", content: [{ type: "text", text }] }];
const llmOf = (fn: (call: number, req: any) => AsyncIterable<LLMEvent> | LLMEvent[]): LLM & { calls: any[] } => {
  const calls: any[] = [];
  return {
    calls,
    stream(req) {
      calls.push({ ...req, messages: structuredClone(req.messages) });
      const r = fn(calls.length - 1, req);
      return Array.isArray(r) ? (async function* () { yield* r; })() : r;
    },
    json: async () => { throw new Error("no json"); },
  };
};
const callTool = (id: string, name: string, input: unknown): LLMEvent[] => [{ type: "done", stopReason: "tool_use", content: [{ type: "tool_use", id, name, input }] }];

describe("bounded execution", () => {
  let runs = 0;
  const def = (name: string, run: ToolDefinition["run"], extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
    name, schema: { name, description: "t", input_schema: { type: "object" } }, validate: (x) => x, run, ...extra,
  });
  beforeEach(() => {
    runs = 0;
    registerTool(def("ah_ok", async () => (runs++, { content: "r" })));
    registerTool(def("ah_fail", async () => (runs++, { content: "<e/>", error: "no such record" })));
    registerTool(def("ah_net", async () => (runs++, { content: "net" }), { approval: "network" }));
  });
  afterEach(() => ["ah_ok", "ah_fail", "ah_net"].forEach(unregisterTool));

  it("stops offering tools after two steps that only repeat earlier calls", async () => {
    const llm = llmOf((_n, req) => (req.tools ? callTool("c", "ah_ok", { x: 1 }) : say("done")));
    const res = await runAgentLoop({ llm, ...base, limits: { maxSteps: 10 } });
    expect(res.budget).toBe("no_progress");
    expect(runs).toBe(1);
    expect(llm.calls).toHaveLength(4);
  });
  it("runs an identical failing call at most twice", async () => {
    const llm = llmOf((n, req) => (n < 5 && req.tools ? callTool(`c${n}`, "ah_fail", { x: 1 }) : say("done")));
    await runAgentLoop({ llm, ...base, limits: { maxSteps: 10 } });
    expect(runs).toBe(2);
  });
  it("answers when the time budget is used up", async () => {
    const llm = llmOf((n, req) => (req.tools ? (async function* () { await new Promise((r) => setTimeout(r, 30)); yield* callTool(`c${n}`, "ah_ok", { n }); })() : say("done")));
    const res = await runAgentLoop({ llm, ...base, limits: { maxSteps: 50, maxTurnMs: 80 } });
    expect(res.budget).toBe("time");
    expect(res.answer).toBe("done");
  });
  it("a silent model stream times out, is retried once, then fails", async () => {
    const signals: AbortSignal[] = [];
    const llm = llmOf((_n, req) => (signals.push(req.signal), (async function* () { await new Promise(() => {}); })() as AsyncIterable<LLMEvent>));
    await expect(runAgentLoop({ llm, ...base, limits: { llmIdleMs: 40, llmRetryDelayMs: 1 } })).rejects.toThrow(/timed out/);
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  });
  it("a named approval mode without a way to ask refuses gated calls", async () => {
    const llm = llmOf((n) => (n === 0 ? callTool("c", "ah_net", {}) : say("done")));
    await runAgentLoop({ llm, ...base, approvalMode: "request" });
    expect(runs).toBe(0);
  });
  it("web search off: the call is refused even if the model makes it", async () => {
    const llm = llmOf((n) => (n === 0 ? callTool("c", "web_search", { query: "x" }) : say("done")));
    const res = await runAgentLoop({ llm, ...base, disableWebSearch: true, db: freshDb() });
    expect(res.searches).toBe(0);
    expect(JSON.stringify(llm.calls[1].messages)).toMatch(/turned off/);
  });
  it("a refusal is reported as such, without another model call", async () => {
    const llm = llmOf(() => [{ type: "done", stopReason: "refusal", content: [] }]);
    const res = await runAgentLoop({ llm, ...base });
    expect(res.answer).toMatch(/declined/);
    expect(llm.calls).toHaveLength(1);
  });
});

describe("streaming", () => {
  it("the first answer streams while the model is still writing", async () => {
    const seen: string[] = [];
    let seenBeforeEnd = 0;
    const text = "word ".repeat(60);
    const llm = llmOf(() => (async function* () {
      for (const w of text.match(/\S+ /g)!) yield { type: "text_delta", text: w } as LLMEvent;
      seenBeforeEnd = seen.join("").length;
      yield { type: "done", stopReason: "end_turn", content: [{ type: "text", text }] } as LLMEvent;
    })());
    const res = await runAgentLoop({ llm, ...base, callbacks: { onToken: (t) => seen.push(t) } });
    expect(seenBeforeEnd).toBeGreaterThan(200);
    expect(seen.join("")).toBe(res.answer);
  });
  it("a short lead-in to a tool call is never shown; a long one is withdrawn", async () => {
    for (const lead of ["Let me check.", "Let me think about this at length. ".repeat(5)]) {
      let shown = "";
      const sent: string[] = [];
      const llm = llmOf((n) => n === 0
        ? [{ type: "text_delta", text: lead }, { type: "done", stopReason: "tool_use", content: [{ type: "text", text: lead }, { type: "tool_use", id: "c", name: "calculate", input: { expression: "1+1" } }] }]
        : say("It is 2."));
      await runAgentLoop({ llm, ...base, db: freshDb(), callbacks: { onToken: (t) => (sent.push(t), (shown += t)), onAnswerReset: () => (shown = "") } });
      expect(shown).toBe("It is 2.");
      if (lead.length < 80) expect(sent.join("")).toBe("It is 2.");
    }
  });
});

describe("text on screen always equals the stored answer", () => {
  it.each(["It is 2.", "The answer is two, and here is a longer explanation of why that is the case. ".repeat(3)])("after a cut-off tool call", async (reply) => {
    let shown = "";
    const lead = "Let me think about this at length. ".repeat(5);
    const llm = llmOf((n) => n === 0
      ? [{ type: "text_delta", text: lead }, { type: "done", stopReason: "max_tokens", content: [{ type: "text", text: lead }, { type: "tool_use", id: "c", name: "calculate", input: {} }] }]
      : say(reply));
    const res = await runAgentLoop({ llm, ...base, db: freshDb(), callbacks: { onToken: (t) => (shown += t), onAnswerReset: () => (shown = "") } });
    expect(shown).toBe(res.answer);
    expect(res.answer).toBe(reply);
  });
  it("a forced search survives a step full of other calls", async () => {
    const p: SearchProvider & { n: number } = { n: 0, search: async () => (p.n++, [{ url: "https://a.com", title: "t", content: "c", publishedAt: null }]) };
    const many = Array.from({ length: 12 }, (_, i) => use(`k${i}`, "calculate", { expression: `${i}+1` }));
    const s = scriptedLlm([tools(many), answer("ok [1]")]);
    await turn(freshDb(), s.llm, "Bitcoin price today?", { searchProvider: p, enforceFreshSearch: true });
    expect(p.n).toBe(1);
  });
  it("silent thinking is given longer than a silent connection", async () => {
    const llm = llmOf(() => (async function* () {
      yield { type: "thinking_started" } as LLMEvent;
      await new Promise((r) => setTimeout(r, 90));
      yield* say("done");
    })());
    expect((await runAgentLoop({ llm, ...base, limits: { llmIdleMs: 50 } })).answer).toBe("done");
    expect(llm.calls).toHaveLength(1);
  });
});

describe("dispatcher errors", () => {
  it("say what is wrong with the arguments", async () => {
    const bad = async (name: string, input: unknown) => (await executeToolCall({ id: "1", name, input }, ctx(), true)).error;
    expect(await bad("web_search", { q: "x" })).toMatch(/query: /);
    expect(await bad("fetch_url", { url: "nope" })).toMatch(/url: /);
    expect(await bad("memory_search", { query: "x", limit: 99 })).toMatch(/limit: /);
    expect(await bad("calculate", { __unparsed_arguments: '{"expr' })).toMatch(/not valid JSON/);
  });
  it("carry a kind", async () => {
    expect((await executeToolCall({ id: "1", name: "nope", input: {} }, ctx(), true)).errorKind).toBe("unknown_tool");
    expect((await executeToolCall({ id: "1", name: "web_search", input: {} }, ctx(), true)).errorKind).toBe("invalid_input");
    expect((await executeToolCall({ id: "1", name: "web_search", input: { query: "x" } }, ctx(), false)).errorKind).toBe("declined");
  });
});

describe("openai-compatible adapter: dropped connections", () => {
  const sse = (...chunks: unknown[]) => new Response(chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join(""), { status: 200 });
  const delta = (d: unknown, finish: string | null = null) => ({ choices: [{ delta: d, finish_reason: finish }] });
  const run = async (res: Response) => {
    vi.stubGlobal("fetch", vi.fn(async () => res));
    for await (const e of createOpenAILlm("k").stream({ system: [], messages: user, model: "m" })) if (e.type === "done") return e;
    throw new Error("no done");
  };
  afterEach(() => void vi.unstubAllGlobals());
  it("partial text is not a finished answer", async () => {
    expect((await run(sse(delta({ content: "The answer is" })))).stopReason).toBe("interrupted");
    expect((await run(sse(delta({ content: "Done." }), "[DONE]"))).stopReason).toBe("end_turn");
  });
  it("a half-sent tool call is not run", async () => {
    const e = await run(sse(delta({ tool_calls: [{ index: 0, id: "a", function: { name: "web_search", arguments: '{"que' } }] })));
    expect(e.stopReason).toBe("interrupted");
  });
  it("nothing at all is a retryable error", async () => {
    await expect(run(sse())).rejects.toThrow(/stream ended without/);
  });
});

describe("anthropic adapter: only settings the model accepts", () => {
  it("per model options and cache breakpoint", async () => {
    const { modelOptions, withCacheBreakpoint } = await import("../src/llm/anthropic.js");
    expect(modelOptions("claude-sonnet-5-5", "medium")).toEqual({ thinking: { type: "between_tools" }, output_config: { effort: "medium" } });
    for (const m of ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]) expect(modelOptions(m, "medium")).toEqual({ output_config: { effort: "medium" } });
    expect(modelOptions("claude-haiku-4-5", "medium")).toEqual({});
    const msgs = [{ role: "user" as const, content: "a" }];
    expect(JSON.stringify(withCacheBreakpoint(msgs))).toContain("ephemeral");
    expect(msgs).toEqual([{ role: "user", content: "a" }]);
  });
  it("never sends a forced tool choice; keeps withheld tools declared but uncallable", async () => {
    vi.resetModules();
    const sent: any[] = [];
    vi.doMock("@anthropic-ai/sdk", () => ({ default: class { messages = { stream: (p: unknown) => (sent.push(p), { async *[Symbol.asyncIterator]() {}, finalMessage: async () => ({ content: [], stop_reason: "end_turn" }) }) }; } }));
    try {
      const { createAnthropicLlm } = await import("../src/llm/anthropic.js");
      const t = [{ name: "web_search", input_schema: { type: "object" as const } }];
      for (const extra of [{ tools: t, forceTool: true, forceToolName: "web_search" }, { withheldTools: t }])
        for await (const _ of createAnthropicLlm("k").stream({ system: [], messages: user, model: "claude-sonnet-5-5", ...extra }));
      expect(sent[0]).not.toHaveProperty("tool_choice");
      expect(sent[1]).toMatchObject({ tools: t, tool_choice: { type: "none" } });
    } finally {
      vi.doUnmock("@anthropic-ai/sdk");
      vi.resetModules();
    }
  });
});

describe("retrieval tools", () => {
  it("tokenizer: any script, word forms, technical names", () => {
    expect(tokenize("मौसम कैसा")).toEqual(["मौसम", "कैसा"]);
    expect(tokenize("prices")).toEqual(tokenize("pricing"));
    expect(tokenize("東京都")).toEqual(["東京", "京都"]);
    expect(tokenize("C++ vs C#")).toEqual(["cplusplus", "vs", "csharp"]);
  });
  it("ranking 1,000 long documents is not quadratic", () => {
    const docs = Array.from({ length: 1000 }, (_, i) => `doc ${i} ${"lorem ipsum dolor sit amet ".repeat(40)}`);
    const t0 = performance.now();
    rankBm25("ipsum 7", docs);
    expect(performance.now() - t0).toBeLessThan(3000);
  });
  it("tables keep their columns", () => {
    const html = `<html><body><article><h1>Pricing</h1><p>${"All plans include support. ".repeat(20)}</p><table><tr><th>Plan</th><th>Price</th></tr><tr><td>Launch</td><td>$19</td></tr></table></article></body></html>`;
    for (const text of [extractHtml(html).text, htmlToText(html)]) {
      expect(text).toMatch(/Plan \| ?Price/);
      expect(text).toMatch(/Launch \| ?\$19/);
    }
  });
  it("a long page: by query, by offset, and the way on", () => {
    const page = `Intro. ${"Filler sentence about nothing. ".repeat(1500)}The enterprise plan costs $999 per month. ${"More filler here. ".repeat(500)}`;
    expect(selectText(page).body).not.toContain("$999");
    expect(selectText(page, "enterprise plan cost").body).toContain("$999");
    expect(selectText(page).note).toMatch(/offset=12000/);
    expect(selectText(page, undefined, 12_000).body.startsWith(page.slice(12_000, 12_050))).toBe(true);
  });
  it("memory_search shows the relevant part of a long answer", () => {
    const long = `${"General remarks. ".repeat(80)}The visa fee is 25 dollars. ${"Closing remarks. ".repeat(40)}`;
    expect(passage(long, "visa fee", 300)).toContain("25 dollars");
  });
  it("claims: word forms and extra words still match; an older value is marked superseded", () => {
    const db = freshDb();
    const claim = (value: string, as_of: string) => ({ subject: "Neon Postgres", attribute: "hosting price", value, as_of, source_url: null, volatility: "high" as const });
    for (const [d, v] of [["2026-10-01", "$19"], ["2026-11-01", "$25"]] as const)
      insertTurnAt(db, { conversationId: d, userContent: "q", assistantContent: "a", localDate: d, localTime: "10:00", tz: "UTC", claims: [claim(v, d)] });
    const r = runLookupClaims(db, { query: "Neon prices plan" });
    expect(r.count).toBe(2);
    expect(r.xml.indexOf("$25")).toBeLessThan(r.xml.indexOf("$19"));
    expect(r.xml.match(/superseded="true"/g)).toHaveLength(1);
  });
  it("get_latest_news tells 'no match' from 'nothing stored'", async () => {
    const c = ctx();
    expect((await latestNewsTool.run({ query: "zzz" }, c)).content).toContain("Nothing stored yet");
    c.db.prepare(`INSERT INTO news_items (id, title, url, source, domain, published_at, fetched_at) VALUES ('1','Hi','https://a.b','s','ai','2026-11-01','2026-11-01')`).run();
    expect((await latestNewsTool.run({ query: "zzz" }, c)).content).toContain("No stored item matches");
  });
});

describe("web search results", () => {
  const provider = (urls: string[]): SearchProvider & { n: number } => {
    const p = { n: 0, search: async () => (p.n++, urls.map((url) => ({ url, title: "t", content: "c", publishedAt: null }))) };
    return p;
  };
  it("one page has one citation number", () => {
    const r = new TurnCitationRegistry();
    const res = (url: string) => [{ url, title: "t", content: "c", publishedAt: null }];
    expect([...r.assign(res("https://www.a.com/x/?utm_source=q"), "t"), ...r.assign(res("https://a.com/x"), "t"), ...r.assign(res("https://a.com/y"), "t")]).toEqual([1, 1, 2]);
  });
  it("an empty result is not cached; a cached one keeps the time it was fetched", async () => {
    const empty = provider([]);
    for (let i = 0; i < 2; i++) await new SearchRunner(empty).run({ query: "ah empty" }, new TurnCitationRegistry());
    expect(empty.n).toBe(2);
    const full = provider(["https://a.com"]);
    const first = await new SearchRunner(full).run({ query: "ah full" }, new TurnCitationRegistry());
    await new Promise((r) => setTimeout(r, 15));
    const second = await new SearchRunner(full).run({ query: "ah full" }, new TurnCitationRegistry());
    expect(second.cached).toBe(true);
    expect(second.sources![0]!.retrievedAt).toBe(first.sources![0]!.retrievedAt);
  });
  it("says when the requested site had nothing", async () => {
    const run = (url: string) => new SearchRunner(provider([url])).run({ query: `ah ${url}`, domains: ["neon.tech"] }, new TurnCitationRegistry());
    expect((await run("https://blog.example.com")).xml).toContain("nothing found on neon.tech");
    expect((await run("https://docs.neon.tech/p")).xml).not.toContain("nothing found");
  });
  it("the same search in other case and punctuation is not run twice; a different letter or direction is", async () => {
    const p = provider(["https://a.com"]);
    const s = scriptedLlm([tools([use("a", "web_search", { query: "vitamin C dose" }), use("b", "web_search", { query: "Vitamin C, dose?" }), use("c", "web_search", { query: "vitamin D dose" }), use("d", "web_search", { query: "flights Delhi to Mumbai" }), use("e", "web_search", { query: "flights Mumbai to Delhi" })]), answer("ok")]);
    await turn(freshDb(), s.llm, "doses", { searchProvider: p });
    expect(p.n).toBe(4);
  });
});

describe("long chats", () => {
  const history = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, conversation_id: "c", role: i % 2 ? "assistant" : "user", content: `message ${i} ${"x".repeat(700)}`, created_at: "" })) as never[];
  it("messages that no longer fit are summarised once and the summary reaches the prompt", async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('c','t','x','x')`).run();
    const dropped = droppedHistory(history, 2000);
    expect(dropped.length).toBeGreaterThan(20);
    let calls = 0;
    const llm = { json: async () => (calls++, { summary: "User plans a <b>wedding</b>, budget 5 lakh; key sk-abcdefgh12345678" }) } as unknown as LLM;
    expect(await updateSummary(db, llm, "c", dropped)).toBe(true);
    while (await updateSummary(db, llm, "c", dropped));
    const n = calls;
    expect(await updateSummary(db, llm, "c", dropped)).toBe(false);
    expect(calls).toBe(n);
    const xml = renderSummaryBlock(db, "c", dropped)!;
    expect(xml).toContain("budget 5 lakh");
    expect(xml).not.toContain("<b>");
    expect(xml).not.toContain("sk-abcdefgh");
    const built = buildContext({ clock: getClock(), tz: "UTC", history, userMessage: "hi", summaryXml: xml, historyTokenBudget: 2000 });
    expect(JSON.stringify(built.messages.at(-1))).toContain("conversation_summary");
    expect(renderSummaryBlock(db, "c", [])).toBeUndefined();
  });
});

describe("privacy and cost", () => {
  it("secrets are redacted, ordinary text is not", () => {
    expect(redactSecrets("https://x.com/a?api_key=abc123&page=2")).toBe("https://x.com/a?api_key=[redacted]&page=2");
    expect(redactSecrets("Authorization: Bearer abcdefghijklmnop1234")).not.toContain("abcdefgh");
    expect(redactSecrets("the key idea is token economics")).toBe("the key idea is token economics");
  });
  it("redaction keeps the record valid JSON and finds quoted and keyed secrets", () => {
    for (const q of ['"password=hunter22"', '"https://x.com/?token=abc123"', 'login password="hunter22" x', "-----BEGIN PRIVATE KEY-----abc"]) {
      const out = JSON.stringify(redactDeep({ q, after: "kept", password: "hunter22" }));
      expect(JSON.parse(out).after).toBe("kept");
      expect(out).not.toMatch(/hunter22|abc123/);
    }
  });
  it("cost is known for listed models only", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 500_000 };
    expect(estimateCostUsd("claude-sonnet-5-5", u)).toBe(2.05); // 0.5M*2 + 0.5M*0.1 + 0.1M*10
    expect(estimateCostUsd("some/model", u)).toBeNull();
  });
});
