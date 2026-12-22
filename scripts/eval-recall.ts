/**
 * Recall and routing evaluation. Offline, deterministic, no keys: runs whole turns with a stub model over a labelled set and
 * looks at what actually reached the model's prompt.
 *
 *   npm run eval:recall                      summary for scripts/eval-data/recall-dev.json
 *   npm run eval:recall -- --failures        also list every wrong case
 *   npm run eval:recall -- --data=<file>     another data set of the same shape
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

process.env.DB_PATH ??= join(mkdtempSync(join(tmpdir(), "minimi-eval-")), "cache.db");
for (const k of ["ANTHROPIC_API_KEY", "NVIDIA_API_KEY", "TAVILY_API_KEY"]) process.env[k] = "";

const here = fileURLToPath(new URL(".", import.meta.url));
const TZ = "Asia/Kolkata";
const NOW = "2026-11-11T06:30:00.000Z"; // Wednesday noon in India

export type RecallData = {
  routing: { id: string; message: string; recall: boolean; freshSearch: boolean; note?: string }[];
  retrieval: {
    history: { key: string; date: string; question: string; answer: string }[];
    queries: { id: string; message: string; relevant: string[]; note?: string }[];
  };
};

export type RecallMetrics = {
  routing: {
    recallPrecision: number;
    recallRecall: number;
    /** Share of ordinary messages that got a memory block (a past chat, or "no record") they did not ask for. */
    unwantedMemoryRate: number;
    searchPrecision: number;
    searchRecall: number;
  };
  retrieval: { recall: number; precision: number; mrr: number; top1: number; noMatchCorrect: number };
  /** What the memory_search tool finds for the same message: the fallback when automatic recall did not trigger. */
  tool: { recall: number; top1: number; /** Nothing returned, or only results labelled weak. */ noMatchCorrect: number };
  latencyMs: { p50: number; p95: number };
  failures: string[];
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 1000 : 1);

export function loadData(path = join(here, "eval-data", "recall-dev.json")): RecallData {
  return JSON.parse(readFileSync(path, "utf8")) as RecallData;
}

export async function evalRecall(data: RecallData): Promise<RecallMetrics> {
  const { runTurn } = await import("../src/agent/run-turn.js");
  const { needsFreshData } = await import("../src/agent/run-turn.js");
  const { FixedClock } = await import("../src/clock.js");
  const { insertTurnAt } = await import("../src/memory/store.js");
  const schema = readFileSync(join(here, "..", "schema.sql"), "utf8");

  const makeDb = () => {
    const db = new DatabaseSync(":memory:");
    db.exec(schema);
    for (const h of data.retrieval.history) {
      insertTurnAt(db, { conversationId: `c_${h.key}`, userContent: h.question, assistantContent: h.answer, localDate: h.date, localTime: "10:30", tz: TZ, title: h.question.slice(0, 60) });
    }
    return db;
  };
  const failures: string[] = [];
  const times: number[] = [];

  /** One whole turn in a new chat; returns the context the model was given and which records it contained, in order. */
  const probe = async (db: DatabaseSync, message: string) => {
    let context = "";
    let memory: { status?: string } = {};
    const llm = {
      async *stream(req: { messages: { content: unknown }[] }) {
        const c = req.messages.at(-1)!.content;
        const text = typeof c === "string" ? c : (c as { text?: string }[]).map((b) => b.text ?? "").join("");
        context ||= text.slice(0, text.lastIndexOf("<user_message>"));
        times.push(performance.now() - t0);
        yield { type: "done" as const, stopReason: "end_turn", content: [{ type: "text" as const, text: "ok" }] };
      },
      async json(): Promise<never> {
        throw new Error("no model");
      },
    };
    const t0 = performance.now();
    await runTurn({ message, tz: TZ, db, clock: new FixedClock(new Date(NOW)), llm: llm as never }, { onMemory: (m) => (memory = m) });
    const shown = data.retrieval.history
      .map((h) => ({ key: h.key, at: context.indexOf(esc(h.question).slice(0, 60)) }))
      .filter((x) => x.at >= 0)
      .sort((a, b) => a.at - b.at)
      .map((x) => x.key);
    return { shown, hasBlock: /<memory[ _>]/.test(context), hit: memory.status === "hit" };
  };

  // Routing: every message against the same past, each in its own database so messages cannot see one another.
  const intent = await import("../src/agent/intent.js").catch(() => null); // absent before the intent module existed
  const c = { rTP: 0, rFP: 0, rFN: 0, sTP: 0, sFP: 0, sFN: 0, unwanted: 0, plain: 0 };
  for (const r of data.routing) {
    const p = await probe(makeDb(), r.message);
    const mode = intent?.decideRecall(r.message).mode;
    // A silent "maybe" lookup that found nothing had no effect, so it is not counted as acting on recall.
    const acted = mode ? mode === "history" || mode === "personal" || p.hasBlock : p.hasBlock;
    const search = needsFreshData(r.message, false, p.hit && (mode === undefined || mode === "history"));
    if (r.recall) acted ? c.rTP++ : (c.rFN++, failures.push(`${r.id} recall missed: ${r.message}`));
    else {
      c.plain++;
      if (acted) (c.rFP++, failures.push(`${r.id} recall not wanted: ${r.message}`));
      if (p.hasBlock) c.unwanted++;
    }
    if (r.freshSearch) search ? c.sTP++ : (c.sFN++, failures.push(`${r.id} search missed: ${r.message}`));
    else if (search) (c.sFP++, failures.push(`${r.id} search not wanted: ${r.message}`));
  }

  const { runMemorySearch } = await import("../src/tools/memory-search.js");
  const { MemoryStore } = await import("../src/memory/store.js");
  const { resolveTimeRefs, stripDateExpressions } = await import("../src/memory/temporal.js");
  const t = { rec: 0, top1: 0, none: 0 };
  const q = { rec: 0, prec: 0, precN: 0, rr: 0, top1: 0, n: 0, none: 0, noneN: 0 };
  for (const x of data.retrieval.queries) {
    const { shown } = await probe(makeDb(), x.message);
    // The model fills in dates itself; here the app's own date parser stands in for it.
    const window = resolveTimeRefs(x.message, new FixedClock(new Date(NOW)), TZ).at(-1)?.candidates.at(-1);
    const args = { query: stripDateExpressions(x.message), ...(window ? { date: window.start, ...(window.end !== window.start ? { end_date: window.end } : {}) } : {}) };
    const xml = runMemorySearch(new MemoryStore(makeDb()), args).xml;
    const found = data.retrieval.history
      .map((h) => ({ key: h.key, at: xml.replace(/&quot;/g, '"').indexOf(esc(h.question).replace(/\s+/g, " ").slice(0, 60)) }))
      .filter((y) => y.at >= 0)
      .sort((a, b) => a.at - b.at)
      .map((y) => y.key);
    if (!x.relevant.length) t.none += found.length && !xml.includes("WEAK matches") ? 0 : 1;
    else {
      t.rec += found.filter((k) => x.relevant.includes(k)).length / x.relevant.length;
      if (x.relevant.includes(found[0] ?? "")) t.top1++;
    }
    if (!x.relevant.length) {
      q.noneN++;
      if (!shown.length) q.none++;
      else failures.push(`${x.id} should find nothing, got ${shown.join(",")}: ${x.message}`);
      continue;
    }
    q.n++;
    const good = shown.filter((k) => x.relevant.includes(k)).length;
    const first = shown.findIndex((k) => x.relevant.includes(k));
    q.rec += good / x.relevant.length;
    if (shown.length) (q.prec += good / shown.length), q.precN++;
    if (first >= 0) q.rr += 1 / (first + 1);
    if (first === 0) q.top1++;
    if (good < x.relevant.length || first !== 0) failures.push(`${x.id} want ${x.relevant.join(",")} got ${shown.join(",") || "-"}: ${x.message}`);
  }
  times.sort((a, b) => a - b);
  const pct = (p: number) => Math.round((times[Math.min(times.length - 1, Math.floor(times.length * p))] ?? 0) * 10) / 10;
  return {
    routing: {
      recallPrecision: ratio(c.rTP, c.rTP + c.rFP),
      recallRecall: ratio(c.rTP, c.rTP + c.rFN),
      unwantedMemoryRate: ratio(c.unwanted, c.plain),
      searchPrecision: ratio(c.sTP, c.sTP + c.sFP),
      searchRecall: ratio(c.sTP, c.sTP + c.sFN),
    },
    retrieval: { recall: ratio(q.rec, q.n), precision: ratio(q.prec, q.precN), mrr: ratio(q.rr, q.n), top1: ratio(q.top1, q.n), noMatchCorrect: ratio(q.none, q.noneN) },
    tool: { recall: ratio(t.rec, q.n), top1: ratio(t.top1, q.n), noMatchCorrect: ratio(t.none, q.noneN) },
    latencyMs: { p50: pct(0.5), p95: pct(0.95) },
    failures,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.argv.find((a) => a.startsWith("--data="))?.slice(7);
  const { failures, ...metrics } = await evalRecall(loadData(path));
  console.log(JSON.stringify(metrics, null, 2));
  if (process.argv.includes("--failures")) console.log(failures.join("\n"));
  else console.log(`${failures.length} wrong cases (--failures lists them)`);
  process.exit(0);
}
