/** Regressions for confirmed bugs: static files, request bodies, failed turns, calculator, tables, files, search, Discover. */
import { answer, capture, count, freshDb, makeApp, rows, scriptedLlm, turn, turnStatus } from "./helpers/integration.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fileInside } from "../src/http/static-file.js";
import { requireJsonObject } from "../src/http/json-body.js";
import { MAX_MESSAGE_CHARS, parseChatBody, parseImportBody } from "../src/http/chat-input.js";
import { userFacingError } from "../src/llm/user-error.js";
import { estimateCostUsd } from "../src/llm/pricing.js";
import type { LLM } from "../src/llm/types.js";
import { discardFailedRegeneration, foldRegeneratedTurn } from "../src/routes.js";
import { citedNumbers, stripInvalidCitations } from "../src/agent/citations.js";
import { evaluateMath } from "../src/tools/calc/parser.js";
import { convertUnits } from "../src/tools/calc/units.js";
import { evaluateDate } from "../src/tools/calc/dates.js";
import { columnStats, toNumber } from "../src/files/table.js";
import { extractUpload } from "../src/files/extract.js";
import { parseBingHtml } from "../src/search/free.js";
import { SearchRunner, TurnCitationRegistry } from "../src/search/tool.js";
import { refreshNow } from "../src/discover/refresh.js";

describe("static files", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "minimi-static-"));
    mkdirSync(join(root, "web", "css"), { recursive: true });
    writeFileSync(join(root, "secret.json"), "{}");
    writeFileSync(join(root, "web", "css", "a b.css"), "x");
    writeFileSync(join(root, "web", ".env"), "KEY=1");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  it("serves files inside the folder only", () => {
    const web = join(root, "web");
    expect(fileInside(web, "/css/a%20b.css")).toBe(join(web, "css", "a b.css"));
    for (const p of ["../secret.json", "..%2fsecret.json", "..%5csecret.json", "css/..%5c..%5csecret.json", "%2e%2e/secret.json", "C:/Windows/win.ini", join(root, "secret.json"), ".env", "css", "", "%", "a%00b"])
      expect(fileInside(web, p), p).toBeNull();
  });
});

describe("request bodies", () => {
  const app = new Hono();
  app.use("*", requireJsonObject);
  app.post("/x", async (c) => c.json({ got: await c.req.json().catch(() => null) }));
  const post = (body: string) => app.request("/x", { method: "POST", body });
  it("answers 400, not 500, to anything that is not a JSON object", async () => {
    for (const b of ["{bad", "null", "[1]", '"text"', "5"]) expect((await post(b)).status, b).toBe(400);
    const ok = await post('{"a":1}');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ got: { a: 1 } }); // the route can still read it
    expect((await post("")).status).toBe(200);
  });
  it("validates chat and import input", () => {
    for (const b of [null, {}, { message: 5 }, { message: "  " }, { message: "x".repeat(MAX_MESSAGE_CHARS + 1) }, { message: "hi", conversationId: 7 }]) expect(parseChatBody(b).ok, JSON.stringify(b)?.slice(0, 40)).toBe(false);
    const r = parseChatBody({ message: " hi ", conversationId: "", model: "nope", attachmentIds: ["a", 3, null] });
    expect(r.ok && r.body).toMatchObject({ message: "hi", conversationId: undefined, model: undefined, attachmentIds: ["a"] });
    expect(parseImportBody({ conversations: [{ messages: [{ role: "user", content: "x", at: "not a date" }] }] }).ok).toBe(false);
  });
});

describe("failed, stopped and repeated turns", () => {
  const failing = (msg: string): LLM => ({ stream: () => (async function* () { throw new Error(msg); })(), json: async () => { throw new Error("no"); } }) as unknown as LLM;

  it("shows one friendly error, keeps secrets out, and stores the redacted cause in the trace", async () => {
    const db = freshDb();
    const cap = capture();
    const raw = `Anthropic error (401): {"message":"invalid x-api-key sk-ant-api03-${"A".repeat(40)}"}`;
    const err = await turn(db, failing(raw), "hello there friend", {}, cap.handlers).then((r) => r, (e) => e);
    expect(err).toBeDefined();
    expect(cap.of("error").length).toBeLessThanOrEqual(1);
    const stored = rows<{ content: string }>(db, `SELECT content FROM messages WHERE role = 'assistant'`);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.content).toContain("API key");
    expect(stored[0]!.content).not.toContain("sk-ant");
    const trace = rows<{ detail: string }>(db, `SELECT detail FROM traces WHERE stage = 'error'`);
    expect(trace).toHaveLength(1);
    expect(trace[0]!.detail).not.toContain("A".repeat(40));

    // The next question must not show the model its own error notice as something it said.
    const { llm, requests } = scriptedLlm([answer("fine")]);
    const conv = rows<{ id: string }>(db, `SELECT id FROM conversations`)[0]!.id;
    await turn(db, llm, "and now?", { conversationId: conv });
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("API key");
  });

  it("maps provider errors to a cause and an action", () => {
    expect(userFacingError(Object.assign(new Error("x"), { status: 429 }))).toContain("rate limiting");
    expect(userFacingError(new TypeError("fetch failed"))).toContain("network");
    expect(userFacingError(new Error("SQLITE_ERROR: secret path C:/x"))).not.toContain("SQLITE");
  });

  it("falls back to the default zone for an unknown time zone", async () => {
    const db = freshDb();
    const r = await turn(db, scriptedLlm([answer("ok")]).llm, "hello", { tz: "Not/AZone" });
    expect(turnStatus(db, r.turnId)).toBe("ok");
  });

  it("keeps what was written before Stop", async () => {
    const db = freshDb();
    const ac = new AbortController();
    const llm = {
      stream: () => (async function* () {
        // Long enough that the loop has shown it: a short opening is held back in case a tool call follows.
        for (let i = 0; i < 40; i++) yield { type: "text_delta", text: `Sentence ${i} of the first half of the answer. ` };
        ac.abort();
        throw new DOMException("aborted", "AbortError");
      })(),
      json: async () => { throw new Error("no"); },
    } as unknown as LLM;
    await turn(db, llm, "tell me", { signal: ac.signal }).catch(() => {});
    expect(rows<{ content: string }>(db, `SELECT content FROM messages WHERE role = 'assistant'`)[0]?.content).toContain("Sentence 1 of the first half of the answer.");
    expect(count(db, "turns", "status = 'aborted'")).toBe(1);
  });

  it("a failed regeneration removes only itself", async () => {
    const db = freshDb();
    const { llm } = scriptedLlm([answer("a")]);
    const t1 = await turn(db, llm, "one");
    const conversationId = t1.conversationId;
    await turn(db, llm, "two", { conversationId });
    await turn(db, llm, "three", { conversationId });
    const again = await turn(db, llm, "one", { conversationId, replacesTurnId: t1.turnId });
    discardFailedRegeneration(db, conversationId, t1.turnId, again.turnId);
    expect(rows<{ content: string }>(db, `SELECT content FROM messages WHERE role = 'user' ORDER BY created_at`).map((m) => m.content)).toEqual(["one", "two", "three"]);
  });

  it("does not show the model the answer it is replacing", async () => {
    const db = freshDb();
    const t1 = await turn(db, scriptedLlm([answer("OLD-ANSWER")]).llm, "one");
    const s = scriptedLlm([answer("new")]);
    await turn(db, s.llm, "one", { conversationId: t1.conversationId, replacesTurnId: t1.turnId });
    expect(JSON.stringify(s.requests[0]!.messages)).not.toContain("OLD-ANSWER");
  });

  it("answers a stored question that never got an answer, without duplicating it", async () => {
    const db = freshDb();
    const { llm } = scriptedLlm([answer("a")]);
    const t1 = await turn(db, llm, "one");
    const aid = rows<{ a: string }>(db, `SELECT assistant_message_id AS a FROM turns`)[0]!.a;
    db.prepare(`UPDATE turns SET assistant_message_id = NULL WHERE id = ?`).run(t1.turnId); // the server died mid-answer
    db.prepare(`DELETE FROM messages WHERE id = ?`).run(aid);
    const t2 = await turn(db, llm, "one", { conversationId: t1.conversationId, replacesTurnId: t1.turnId });
    foldRegeneratedTurn(db, t1.turnId, t1.conversationId, t2.turnId);
    expect(count(db, "messages", "role = 'user'")).toBe(1);
    expect(count(db, "turns")).toBe(1);
  });
});

it("counts cache writes at their higher price", () => {
  const plain = estimateCostUsd("claude-opus-5-6", { inputTokens: 1000, outputTokens: 0 } as never)!;
  const written = estimateCostUsd("claude-opus-5-6", { inputTokens: 1000, outputTokens: 0, cacheWriteInputTokens: 1000 } as never)!;
  expect(written).toBeGreaterThan(plain);
});

describe("per-tool switches", () => {
  it("lists tools, stores the choice, hides the tool from the model and refuses it anyway", async () => {
    const db = freshDb();
    const app = makeApp(db);
    const { tools } = (await (await app.request("/api/tools")).json()) as { tools: { name: string; description: string; category: string }[] };
    expect(tools.length).toBeGreaterThan(30);
    expect(tools.every((t) => t.description && t.category)).toBe(true);
    const put = (disabledTools: unknown) => app.request("/api/preferences", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ disabledTools }) });
    expect((await put("calculate")).status).toBe(200);
    expect((await put("DROP TABLE; x")).status).toBe(400);
    const s = scriptedLlm([{ kind: "tools", calls: [{ id: "c1", name: "calculate", input: { expression: "1+1" } }] }, answer("ok")]);
    await turn(db, s.llm, "what is 1+1");
    expect(s.resultsFor(1).c1).toContain("turned off");
  });
});

describe("citations and code", () => {
  const valid = new Set([1]);
  it("never touches code, and still removes invented citations around it", () => {
    for (const code of ["`arr[7]`", "``a`[7]``", "```js\nx = arr[7];\n```", "~~~\nx[7]\n~~~", "```py\ncut off[7]"]) {
      expect(stripInvalidCitations(`Fact [1][9].\n${code}`, valid), code).toBe(`Fact [1].\n${code}`);
      expect(citedNumbers(`Fact [1].\n${code}`), code).toEqual([1]);
    }
    expect(stripInvalidCitations("```\na[2]\n```\nThen [2] and [1].", valid)).toBe("```\na[2]\n```\nThen  and [1].");
  });
  it("a stray backtick does not shield the rest of the answer", () => {
    expect(stripInvalidCitations("A ` tick.\n\nNext [9] para ` end.", valid)).not.toContain("[9]");
  });
});

describe("calculator", () => {
  const m = (e: string) => evaluateMath(e).result;
  it("is exact for whole numbers of any size", () => {
    expect(m("2^64")).toBe("18446744073709551616");
    expect(m("factorial(20)")).toBe("2432902008176640000");
    expect(m("factorial(25)")).toBe("15511210043330985984000000");
    expect(m("123456789 * 987654321")).toBe("121932631112635269");
    expect(m("9007199254740993 + 0")).toBe("9007199254740993");
    expect(m("10^30 / 10^28")).toBe("100");
    expect(m("-(2^64) % 10")).toBe("-6");
  });
  it("marks what it had to round, and keeps the usual limits", () => {
    expect(evaluateMath("2^64 * 1.5").text).toContain("≈");
    expect(evaluateMath("2^64").text).not.toContain("≈");
    expect(() => m("10^400")).toThrow();
    expect(() => m("2^64 / 0")).toThrow(/zero/);
  });
  it("keeps 15 digits and still hides binary noise", () => {
    expect(m("1234567.891234 + 0")).toBe("1234567.891234");
    expect(m("0.1 + 0.2")).toBe("0.3");
    expect(m("1.1 * 1.1")).toBe("1.21");
  });
  it("adds percentages to percentages plainly, and to numbers as a share of them", () => {
    expect(m("9% + 9%")).toBe("0.18");
    expect(m("18% - 3% + 1%")).toBe("0.16");
    expect(m("100 + 9% + 9%")).toBe("118.81");
    expect(m("240 + 15%")).toBe("276");
  });
  it("does not read milli as mega", () => {
    expect(convertUnits("5000 mWh to Wh").result).toContain("5");
    expect(convertUnits("5000 mWh to Wh").result).not.toContain("000");
    expect(convertUnits("1 MWh to kWh").result).toContain("1000");
    expect(convertUnits("1000 mPa to Pa").result).toMatch(/^1\b/);
    expect(convertUnits("1 MPa to bar").result).toMatch(/^10\b/);
  });
  it("uses the zone written in the text", () => {
    expect(evaluateDate("Mar 5 2026 3pm EST + 2 hours", { timezone: "UTC" }).result).toContain("22:00");
  });
});

describe("table figures", () => {
  it("reads negatives the way spreadsheets write them", () => {
    for (const [s, n] of [["-$5,000", -5000], ["$-12", -12], ["(5,000)", -5000], ["($1,200.50)", -1200.5], ["12,34,567", 1234567], ["\u22123", -3], ["45%", 45]] as const) expect(toNumber(s), s).toBe(n);
    for (const s of ["(abc)", "-$-5", "1,2,3", "5-6", "()"]) expect(toNumber(s), s).toBeNull();
  });
  it("sums exactly, says what it left out and survives long columns", () => {
    const [s] = columnStats(["amt"], [...Array.from({ length: 18 }, () => ["100"]), ["n/a"], [""]]) as [any];
    expect(s).toMatchObject({ type: "number", count: 18, empty: 1, nonNumeric: 1, sum: 1800 });
    expect((columnStats(["x"], [["1234567890123"], ["1"]])[0] as any).sum).toBe(1234567890124);
    const big = columnStats(["x"], Array.from({ length: 200_000 }, (_, i) => [String(i)]))[0] as any;
    expect([big.min, big.max]).toEqual([0, 199_999]);
    expect((columnStats(["x"], Array.from({ length: 10 }, () => ["0.1"]))[0] as any).sum).toBe(1);
  });
});

describe("text encodings", () => {
  const up = (bytes: number[] | Uint8Array, name = "a.csv") => extractUpload({ name, bytes: Uint8Array.from(bytes) });
  it("reads Excel's windows-1252 and UTF-16 text instead of garbling it", async () => {
    expect((await up([...Buffer.from("name,city\nJos"), 0xe9, ...Buffer.from(",Z"), 0xfc, ...Buffer.from("rich\n")])).text).toContain("José,Zürich");
    expect((await up(Buffer.from("\ufeffa,b\n1,é", "utf16le"), "a.csv")).text).toContain("1,é");
  });
  it("still refuses binary data and other encodings", async () => {
    await expect(up([1, 2, 3, 0xff, 0xfe, 5])).rejects.toThrow();
    await expect(up([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea], "a.txt")).rejects.toThrow(/UTF-8/); // Shift-JIS
  });
});

describe("keyless search", () => {
  const html = (t: string) => `<li class="b_algo"><h2><a href="https://e.com/a">${t}</a></h2><p>text</p></li>`;
  it("survives impossible character codes and decodes once", () => {
    expect(parseBingHtml(html("A &#9999999; B &amp;lt;b&amp;gt; &#8364;"))[0]!.title).toBe("A &#9999999; B &lt;b&gt; €");
  });
  it("warns when the date filter could not be applied", async () => {
    const undated = { search: async () => [{ url: "https://e.com/x", title: "t", content: "c", publishedAt: null }] };
    const run = (p: any, input: any) => new SearchRunner(p).run(input, new TurnCitationRegistry());
    expect((await run(undated, { query: "bug-fixes undated q", start_date: "2026-11-01" })).xml).toContain("start_date filter was not applied");
    expect((await run(undated, { query: "bug-fixes undated q2" })).xml).not.toContain("start_date");
    const dated = { search: async () => [{ url: "https://e.com/x", title: "t", content: "c", publishedAt: "2026-11-20" }] };
    expect((await run(dated, { query: "bug-fixes dated q", start_date: "2026-11-01" })).xml).not.toContain("not applied");
  });
});

describe("Discover refresh", () => {
  const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>
    <item><title>Acme raises $5M seed round</title><link>https://e.com/acme</link><description>Acme raises $5M</description><pubDate>Tue, 24 Nov 2026 10:00:00 GMT</pubDate></item>
    <item><title>Bogus raises $9M seed round</title><link>https://e.com/bogus</link><description>Bogus raises $9M</description><pubDate>Tue, 24 Nov 2026 09:00:00 GMT</pubDate></item></channel></rss>`;
  afterEach(() => vi.restoreAllMocks());
  it("asks about a headline once, and a corrected or rejected one stays that way", async () => {
    const db = freshDb();
    let asked = 0;
    const deps = {
      feeds: [{ name: "F", kind: "funding", url: "https://e.com/feed", domain: "e.com" }] as never,
      fetchFeed: async () => feed,
      now: () => new Date("2026-11-25T00:00:00Z"),
      refine: async (c: any[]) => {
        asked += c.length;
        return c.map((x) => (x.title.startsWith("Bogus") ? null : { ...x.extraction, company: "Acme Robotics" }));
      },
    };
    for (let i = 0; i < 3; i++) await refreshNow(db, deps as never);
    expect(asked).toBe(2);
    expect(rows<{ company: string }>(db, `SELECT company FROM startup_fundings`)).toEqual([{ company: "Acme Robotics" }]);
  });
  it("does not store one article twice when its parsed name changes", async () => {
    const db = freshDb();
    const deps = (xml: string) => ({ feeds: [{ name: "F", kind: "funding", url: "https://e.com/feed", domain: "e.com" }], fetchFeed: async () => xml, now: () => new Date("2026-11-25T00:00:00Z") }) as never;
    await refreshNow(db, deps(feed));
    const n = count(db, "startup_fundings");
    await refreshNow(db, deps(feed.replaceAll("Acme", "Acmecorp")));
    expect(count(db, "startup_fundings")).toBe(n);
  });
});
