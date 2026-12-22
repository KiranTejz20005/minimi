/** One test per confirmed recall failure. Whole turns through runTurn; only the model and the web are stubbed. */
import { answer, capture, freshDb, messageText, rows, scriptedLlm, tools, turn, use } from "./helpers/integration.js";
import { describe, expect, it } from "vitest";
import type { LLM } from "../src/llm/types.js";
import { FixedClock } from "../src/clock.js";
import { insertTurnAt } from "../src/memory/store.js";
import { saveMemory } from "../src/memory/saved.js";
import { MemoryStore } from "../src/memory/store.js";
import { resolveTemporal } from "../src/memory/temporal.js";
import { runMemorySearch } from "../src/tools/memory-search.js";
import { evalRecall, loadData } from "../scripts/eval-recall.js";

const NOW = new FixedClock(new Date("2026-11-11T06:30:00.000Z")); // Wednesday
const past = (db: ReturnType<typeof freshDb>, conv: string, date: string, q: string, a: string) =>
  insertTurnAt(db, { conversationId: conv, userContent: q, assistantContent: a, localDate: date, localTime: "10:00", tz: "Asia/Kolkata" }).id;
const promptOf = (s: ReturnType<typeof scriptedLlm>, i = 0) => {
  const t = messageText(s.requests[i]!.messages.at(-1)!);
  return t.slice(0, t.lastIndexOf("<user_message>"));
};
const ask = async (db: ReturnType<typeof freshDb>, message: string, extra = {}) => {
  const s = scriptedLlm([answer("ok")]);
  const cap = capture();
  const res = await turn(db, s.llm, message, extra, cap.handlers, NOW);
  return { res, prompt: promptOf(s), memory: cap.of("memory")[0] as { status: string }, s };
};

describe("the message being answered is never a memory", () => {
  it.each([
    "What are the latest AI news headlines today?",
    "What did the Fed say about interest rates yesterday?",
    "What did we discuss about Postgres hosting?",
    "Last Tuesday I asked about Postgres hosting, has it changed?",
  ])("%s", async (message) => {
    const { res, prompt, memory } = await ask(freshDb(), message);
    expect(res.recalledIds).toEqual([]);
    expect(memory.status).not.toBe("hit");
    expect(prompt).not.toContain('status="hit"');
  });

  it("regenerating an answer does not recall the turn being replaced", async () => {
    const db = freshDb();
    const old = past(db, "c1", "2026-11-11", "What did we decide about the Lisbon trip budget?", "I have no record of that.");
    const { res } = await ask(db, "What did we decide about the Lisbon trip budget?", { conversationId: "c1", replacesTurnId: old });
    expect(res.recalledIds).toEqual([]);
  });

  it("the memory_search tool does not return the turn that called it", async () => {
    const db = freshDb();
    const s = scriptedLlm([tools([use("m", "memory_search", { query: "zanzibar ferry timetable" })]), answer("none")]);
    await turn(db, s.llm, "zanzibar ferry timetable please", {}, {}, NOW);
    expect(s.resultsFor(1).m).toContain('count="0"');
  });

  it("failed, cancelled and unfinished turns are not memories", async () => {
    const db = freshDb();
    for (const status of ["error", "aborted"]) {
      const id = past(db, `c_${status}`, "2026-11-10", "Compare kayak rental prices", "LLM request failed (500)");
      db.prepare(`UPDATE turns SET status = ? WHERE id = ?`).run(status, id);
    }
    const id = past(db, "c_open", "2026-11-10", "Compare kayak rental prices", "x");
    db.prepare(`UPDATE turns SET assistant_message_id = NULL WHERE id = ?`).run(id);
    expect((await ask(db, "What did you say about kayak rental prices?")).res.recalledIds).toEqual([]);
    expect((await ask(db, "What did I ask you yesterday?")).res.recalledIds).toEqual([]);
  });
});

describe("recall is triggered by meaning, not by dates or single words", () => {
  const history = () => {
    const db = freshDb();
    past(db, "c1", "2026-11-10", "Compare Bitcoin and Ethereum for a beginner", "Bitcoin is the simpler start.");
    past(db, "c2", "2026-11-08", "Explain interest rates and the Fed", "The Fed sets a target range.");
    return db;
  };
  it.each([
    "What did the Fed chair say yesterday about interest rates?",
    "Bitcoin price today?",
    "Who won the F1 race last Sunday?",
    "Apple announced it again, what changed?",
    "The minister mentioned a new tax yesterday, what is it?",
    "Say that again in Spanish",
    "Which films were previously banned in India?",
    "What happened in Paris on 3 November 2024?",
  ])("no memory block for: %s", async (message) => {
    const { prompt, memory } = await ask(history(), message);
    expect(prompt).not.toMatch(/<memory/);
    expect(memory.status).toBe("none");
  });

  it("a genuine request finds the right record, by topic and by date", async () => {
    const db = history();
    const pg = past(db, "c3", "2026-11-03", "Compare Postgres hosting prices", "Neon starts at $19.");
    past(db, "c4", "2026-11-03", "Best running shoes for flat feet", "Try stability shoes.");
    expect((await ask(db, "What did you tell me about Postgres pricing?")).res.recalledIds).toEqual([pg]);
    expect((await ask(db, "On 3 November I asked about Postgres hosting. Is it still right?")).res.recalledIds).toEqual([pg]);
  });

  it("a record that only shares a word is not presented as the answer", async () => {
    const db = history();
    const { prompt } = await ask(db, "What did we decide about the interest-free kitchen appliance loan from Samsung?");
    expect(prompt).not.toContain('status="hit"');
  });

  it("finds the match in a history of one and in a history of 400 (no fixed BM25 cutoff)", async () => {
    const small = freshDb();
    const only = past(small, "c1", "2026-11-03", "Postgres hosting", "Neon.");
    expect((await ask(small, "What did we say about Postgres hosting?")).res.recalledIds).toEqual([only]);
    const big = freshDb();
    for (let i = 0; i < 400; i++) past(big, `f${i}`, "2026-10-01", `Filler question number ${i} on gardening`, "Water it weekly.");
    const target = past(big, "t", "2026-08-02", "Postgres hosting", "Neon.");
    expect((await ask(big, "What did we say about Postgres hosting?")).res.recalledIds).toEqual([target]);
  }, 20_000);

  it("the same question asked twice is one memory, the newest", async () => {
    const db = freshDb();
    past(db, "a", "2026-10-01", "Best budget tripod?", "The Alpha.");
    const newer = past(db, "b", "2026-11-05", "Best budget tripod?", "The Beta.");
    expect((await ask(db, "Which tripod did you recommend?")).res.recalledIds).toEqual([newer]);
  });

  it("works in Hindi", async () => {
    const db = history();
    const id = past(db, "h", "2026-11-01", "पासपोर्ट रिन्यू कैसे करें?", "पासपोर्ट सेवा पर आवेदन करें।");
    expect((await ask(db, "पासपोर्ट के बारे में तुमने क्या बताया था?")).res.recalledIds).toEqual([id]);
  });

  it("paraphrases: related words from the fast model widen the search once, and only after a miss", async () => {
    const db = history();
    const id = past(db, "w", "2026-11-01", "Front-load washing machine under 40000", "The Bosch 8 kg.");
    let calls = 0;
    const withWords = (words: string[]): LLM => ({ ...scriptedLlm([answer("ok")]).llm, json: async <T,>() => (calls++, { words } as T) });
    const hit = await turn(db, withWords(["washing", "machine", "Bosch"]), "What did you suggest for cleaning clothes at home?", {}, {}, NOW);
    expect(hit.recalledIds).toEqual([id]);
    expect(calls).toBe(1);
    await turn(db, withWords([]), "What did you tell me about Bitcoin and Ethereum?", {}, {}, NOW);
    expect(calls).toBe(1);
  });
});

describe("the recall index follows every change of the data", () => {
  it("edited and deleted turns, and databases created before the index existed", async () => {
    const db = freshDb();
    const id = past(db, "c1", "2026-11-03", "Tell me about axolotls", "They regrow limbs.");
    expect((await ask(db, "What did you say about axolotls?")).res.recalledIds).toEqual([id]);
    db.prepare(`UPDATE messages SET content = 'Tell me about narwhals' WHERE id = (SELECT user_message_id FROM turns WHERE id = ?)`).run(id);
    expect((await ask(db, "What did you say about narwhals?")).res.recalledIds).toEqual([id]);
    db.exec(`DELETE FROM turn_index; DELETE FROM turns_fts;`); // an old database: rows, no index
    expect((await ask(db, "What did you tell me about narwhals?")).res.recalledIds).toContain(id);
    db.prepare(`DELETE FROM turns WHERE id = ?`).run(id);
    expect((await ask(db, "Which narwhals fact did you give me?")).res.recalledIds).not.toContain(id);
  });
});

describe("forced search cannot be switched off by an irrelevant memory", () => {
  const forced = async (message: string, first = answer("From what I remember, 42.")) => {
    const db = freshDb();
    past(db, "c1", "2026-11-10", "Bitcoin price today?", "It was 90k.");
    const s = scriptedLlm([first, answer("Fresh answer [1].")]);
    const cap = capture();
    const res = await turn(db, s.llm, message, { enforceFreshSearch: true }, cap.handlers, NOW);
    return { res, s, shown: cap.of("token").join("") };
  };
  it("searches even when the model answers from its head, and never shows that answer", async () => {
    const { res, shown } = await forced("Bitcoin price today?");
    expect(res.searchCount).toBe(1);
    expect(shown).toBe(res.answer);
    expect(shown).not.toContain("From what I remember");
  });
  it("another tool call does not count as the search", async () => {
    const { res, s } = await forced("Bitcoin price today?", tools([use("c", "calculate", { expression: "1+1" })]));
    expect(res.searchCount).toBe(1);
    expect(Object.keys(s.resultsFor(1))).toHaveLength(2);
  });
  it("is not forced for a recall request", async () => {
    expect((await forced("What did you tell me yesterday about the Bitcoin price?")).res.searchCount).toBe(0);
  });
});

describe("memory switched off, conflicts and trace", () => {
  it("Settings > Memory off: no recall, tools not offered, and refused if called anyway", async () => {
    const db = freshDb();
    past(db, "c1", "2026-11-03", "Postgres hosting", "Neon.");
    db.prepare(`INSERT INTO settings (key, value) VALUES ('pref.memoryRecall', 'false')`).run();
    const s = scriptedLlm([tools([use("m", "memory_search", { query: "postgres hosting" })]), answer("ok")]);
    await turn(db, s.llm, "What did we say about Postgres hosting?", {}, {}, NOW);
    expect(promptOf(s)).not.toMatch(/<memory/);
    expect(s.requests[0]!.toolNames).not.toContain("memory_search");
    expect(s.resultsFor(1).m).toMatch(/turned off/);
    expect(s.resultsFor(1).m).not.toContain("Neon");
  });
  it("a contradicting saved memory is reported, not silently kept or replaced", () => {
    const db = freshDb();
    const a = saveMemory(db, { text: "My favourite colour is blue" });
    expect(saveMemory(db, { text: "My favorite color is green" }).conflicts.map((m) => m.id)).toEqual([a.memory.id]);
    expect(saveMemory(db, { text: "My favourite food is dosa" }).conflicts).toEqual([]);
    saveMemory(db, { text: "My sister is a doctor" });
    expect(saveMemory(db, { text: "My sister is allergic to peanuts" }).conflicts).toEqual([]);
  });
  it("Memory off also hides chat excerpts stored by an earlier memory_search in the same chat", async () => {
    const db = freshDb();
    past(db, "c1", "2026-11-03", "Postgres hosting", "Neon starts at nineteen.");
    const first = await turn(db, scriptedLlm([tools([use("m", "memory_search", { query: "postgres hosting" })]), answer("ok")]).llm, "check postgres hosting notes", {}, {}, NOW);
    const conversationId = rows<{ conversation_id: string }>(db, `SELECT conversation_id FROM turns WHERE id = ?`, first.turnId)[0]!.conversation_id;
    db.prepare(`INSERT INTO settings (key, value) VALUES ('pref.memoryRecall', 'false')`).run();
    expect((await ask(db, "and the next one?", { conversationId })).prompt).not.toContain("nineteen");
  });
  it("things that differ by one character stay separate", async () => {
    const db = freshDb();
    const three = past(db, "a", "2026-11-01", "How much is the Tesla Model 3?", "39k.");
    past(db, "b", "2026-11-05", "How much is the Tesla Model S?", "95k.");
    expect((await ask(db, "What did you tell me about the Tesla Model 3 price?")).res.recalledIds[0]).toBe(three);
  });
  it("memory_search with only filler words still searches", () => {
    const db = freshDb();
    const id = past(db, "a", "2026-11-01", "Help me write my new year plan", "Sure.");
    expect(runMemorySearch(new MemoryStore(db), { query: "new year plan" }).ids).toContain(id);
  });
  it("only an opening greeting goes to the fast model", async () => {
    const { planRequest } = await import("../src/agent/intent.js");
    expect(planRequest("ok").complexity).toBe("trivial");
    expect(planRequest("ok", { hasHistory: true }).complexity).toBe("simple");
  });
  it("the trace explains the decision", async () => {
    const db = freshDb();
    const id = past(db, "c1", "2026-11-03", "Postgres hosting", "Neon.");
    const { res } = await ask(db, "What did we say about Postgres hosting?");
    const detail = (stage: string) => JSON.parse(rows<{ detail: string }>(db, `SELECT detail FROM traces WHERE turn_id = ? AND stage = ?`, res.turnId, stage)[0]!.detail);
    expect(detail("intent")).toMatchObject({ intent: "recall", recall: "history", freshSearch: false });
    expect(detail("intent").reason).toBeTruthy();
    expect(detail("retrieve").scores[0]).toMatchObject({ id });
    expect(detail("retrieve").scores[0].confidence).toBeGreaterThan(0.5);
  });
});

describe("date ranges", () => {
  const window = (m: string) => resolveTemporal(m, NOW.now(), "Asia/Kolkata").map((r) => r.candidates[0]);
  it.each([
    ["What came up between 22 and 24 October?", "2026-10-22", "2026-10-24"],
    ["What did we discuss from 1 to 5 Nov?", "2026-11-01", "2026-11-05"],
    ["Topics from the 3rd of this month?", "2026-11-03", "2026-11-03"],
    ["What did I ask in October?", "2026-10-01", "2026-10-31"],
  ])("%s", (message, start, end) => {
    expect(window(message)[0]).toEqual({ start, end });
  });
  it("numbers near a month-like word are not a date range, and impossible or huge input is safe", () => {
    expect(window("What did we discuss yesterday about growing from 5 to 10 marketing hires?")).toEqual([{ start: "2026-11-10", end: "2026-11-10" }]);
    // No 31 November: look at the whole month rather than at a day in December.
    expect(window("What did I ask on the 31st of this month?")).toEqual([{ start: "2026-11-01", end: "2026-11-30" }]);
    expect(() => window("since ".repeat(4000))).not.toThrow();
  });
  it("the day before yesterday is not yesterday", () => {
    expect(window("What did we discuss the day before yesterday?")).toEqual([{ start: "2026-11-09", end: "2026-11-09" }]);
  });
  it("memory_search lists a date range without a topic and labels weak matches", () => {
    const db = freshDb();
    const a = past(db, "a", "2026-10-22", "Sourdough starter care", "Feed it daily.");
    const b = past(db, "b", "2026-10-24", "Visa for Japan", "Apply online.");
    past(db, "c", "2026-10-30", "Bike chain oil", "Dry lube.");
    const store = new MemoryStore(db);
    expect(runMemorySearch(store, { date: "2026-10-22", end_date: "2026-10-24" }).ids).toEqual([a, b]);
    expect(runMemorySearch(store, { date: "2026-10-22", end_date: "2026-10-01" }).error).toBeTruthy();
    expect(runMemorySearch(store, {}).error).toBeTruthy();
    expect(runMemorySearch(store, { query: "sourdough starter" }).xml).not.toContain("WEAK");
    expect(runMemorySearch(store, { query: "japan embassy queue parking permit office" }).xml).toContain("WEAK");
  });
});

/** Floors a little under the measured values, so a change that makes recall or routing worse fails here. */
describe("recall evaluation does not regress", () => {
  it.each([
    ["recall-dev", 0.95, 0.9, 0.7, 0.95, 0.95],
    ["recall-dev-2", 0.94, 0.75, 0.57, 0.93, 0.78],
    ["recall-heldout", 0.85, 0.5, 0.35, 0.75, 0.35],
  ])("%s", async (name, precision, recall, found, searchPrecision, searchRecall) => {
    const m = await evalRecall(loadData(`scripts/eval-data/${name}.json`));
    expect(m.routing.recallPrecision).toBeGreaterThanOrEqual(precision);
    expect(m.routing.recallRecall).toBeGreaterThanOrEqual(recall);
    expect(m.routing.searchPrecision).toBeGreaterThanOrEqual(searchPrecision);
    expect(m.routing.searchRecall).toBeGreaterThanOrEqual(searchRecall);
    expect(m.retrieval.noMatchCorrect).toBeGreaterThanOrEqual(0.7);
    expect(m.routing.unwantedMemoryRate).toBeLessThanOrEqual(0.06);
    expect(m.retrieval.recall).toBeGreaterThanOrEqual(found);
    expect(m.retrieval.precision).toBeGreaterThanOrEqual(0.93);
  }, 60_000);
});
