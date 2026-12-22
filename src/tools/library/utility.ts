import { createHash, randomInt, randomUUID } from "node:crypto";
import { DateTime, IANAZone } from "luxon";
import { z } from "zod";
import { decodeEntities } from "../../discover/rss.js";
import { block, clip, defineTool, escBody, failure, num } from "../define.js";
import { esc } from "../http-json.js";

const TEXT = z.string().min(1).max(100_000);
const segments = (text: string, granularity: "grapheme" | "word" | "sentence") => new Intl.Segmenter("en", { granularity }).segment(text);

export const textStatsTool = defineTool({
  name: "text_stats",
  title: "Count text",
  category: "utility",
  hint: "exact counts of characters, words, sentences, or of a letter or phrase in a text; never count by eye",
  description: "Exact counts for a text: characters, words, sentences, lines, reading time, most used words, and how often a letter or phrase occurs. Use it for any length limit or \"how many\" question about text, including letters in a word.",
  input: {
    text: TEXT,
    count: z.string().min(1).max(200).optional().describe("Letter, word or phrase to count. Overlaps are not counted twice."),
    case_sensitive: z.boolean().optional().describe("For count. Default false."),
    whole_word: z.boolean().optional().describe('For count: "cat" does not match "category". Default false.'),
  },
  label: (r) => (r.count ? `"${r.count}" in ${clip(String(r.text ?? ""), 60)}` : clip(String(r.text ?? ""), 80)),
  run: async ({ text, count, case_sensitive, whole_word }) => {
    let chars = 0;
    let noSpace = 0;
    for (const { segment } of segments(text, "grapheme")) {
      chars++;
      if (/\S/.test(segment)) noSpace++;
    }
    const words = [...segments(text, "word")].filter((s) => s.isWordLike).map((s) => s.segment);
    const sentences = [...segments(text, "sentence")].filter((s) => /[\p{L}\p{N}]/u.test(s.segment)).length;
    const freq = new Map<string, number>();
    for (const w of words) if (w.length > 3) freq.set(w.toLowerCase(), (freq.get(w.toLowerCase()) ?? 0) + 1);
    const top = [...freq].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]).slice(0, 8);
    const lines = [
      `characters: ${chars} (${noSpace} without spaces); words: ${words.length}; sentences: ${sentences}; lines: ${text.split(/\r\n|\r|\n/).length}; UTF-8 bytes: ${Buffer.byteLength(text)}`,
      `reading time: about ${Math.max(1, Math.round(words.length / 230))} min at 230 words a minute`,
      top.length > 0 && `most used words over 3 letters: ${esc(top.map(([w, n]) => `${w} ${n}`).join(", "))}`,
    ];
    if (count) {
      const literal = count.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
      const re = new RegExp(whole_word ? `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])` : literal, case_sensitive ? "gu" : "giu");
      const n = [...text.matchAll(re)].length;
      lines.unshift(`${escBody(JSON.stringify(count))} occurs ${n} ${n === 1 ? "time" : "times"} (${case_sensitive ? "case-sensitive" : "ignoring case"}${whole_word ? ", whole words" : ""})`);
    }
    return { content: block("text_stats", {}, lines) };
  },
});

const b64 = (s: string) => {
  const t = s.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!t || !/^[A-Za-z0-9+/]+$/.test(t) || t.length % 4 === 1) throw new Error("not valid base64");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(t, "base64"));
  } catch {
    throw new Error("the base64 decodes to binary data, not text");
  }
};
const linesOf = (s: string) => s.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
const hash = (alg: string) => (s: string) => createHash(alg).update(s, "utf8").digest("hex");
const words = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

const TRANSFORMS: Record<string, (s: string, zone: string) => string> = {
  uppercase: (s) => s.toUpperCase(),
  lowercase: (s) => s.toLowerCase(),
  title_case: (s) => s.toLowerCase().replace(/(^|[\s([{"“‘/-])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase()),
  slug: (s) => words(s).join("-"),
  snake_case: (s) => words(s).join("_"),
  camel_case: (s) => words(s).map((w, i) => (i ? w[0]!.toUpperCase() + w.slice(1) : w)).join(""),
  reverse: (s) => [...segments(s, "grapheme")].map((x) => x.segment).reverse().join(""),
  sort_lines: (s) => linesOf(s).sort(new Intl.Collator("en", { numeric: true }).compare).join("\n"),
  unique_lines: (s) => [...new Set(linesOf(s))].join("\n"),
  base64_encode: (s) => Buffer.from(s, "utf8").toString("base64"),
  base64_decode: b64,
  url_encode: (s) => encodeURIComponent(s),
  url_decode: (s) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, " "));
    } catch {
      throw new Error("not valid percent-encoding");
    }
  },
  html_escape: (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"),
  html_unescape: decodeEntities,
  md5: hash("md5"),
  sha1: hash("sha1"),
  sha256: hash("sha256"),
  sha512: hash("sha512"),
  format_json: (s) => JSON.stringify(JSON.parse(s), null, 2),
  minify_json: (s) => JSON.stringify(JSON.parse(s)),
  unix_to_date: (s, zone) => {
    const n = Number(s.trim());
    if (!s.trim() || !Number.isFinite(n)) throw new Error("not a number");
    const d = DateTime.fromMillis(Math.abs(n) >= 1e11 ? n : n * 1000, { zone });
    if (!d.isValid) throw new Error("outside the range of dates");
    return `${d.toFormat("ccc d MMM yyyy HH:mm:ss")} ${zone} (${d.toUTC().toISO()})`;
  },
  date_to_unix: (s, zone) => {
    const d = DateTime.fromISO(s.trim().replace(" ", "T"), { zone });
    if (!d.isValid) throw new Error("use an ISO date such as 2026-12-22T09:30");
    return String(Math.floor(d.toSeconds()));
  },
};
type Operation = keyof typeof TRANSFORMS & string;

export const transformTextTool = defineTool({
  name: "transform_text",
  title: "Transform text",
  category: "utility",
  hint: "exact encoding, hashing, case, sorting lines, JSON formatting, Unix timestamps; never do these by hand",
  description: "Apply one exact operation to a text: change case, slug, sort or de-duplicate lines, base64, URL and HTML encoding, md5/sha hashes, format or minify JSON (also checks that it is valid), Unix timestamps.",
  input: {
    operation: z.enum(Object.keys(TRANSFORMS) as [Operation, ...Operation[]]),
    text: TEXT,
    timezone: z.string().trim().max(64).refine((zone) => IANAZone.isValidZone(zone), "an IANA zone such as Asia/Kolkata").optional().describe("For the two timestamp operations. Default UTC."),
  },
  label: (r) => `${String(r.operation ?? "").replace(/_/g, " ")}: ${clip(String(r.text ?? ""), 60)}`,
  run: async ({ operation, text, timezone = "UTC" }) => {
    let out: string;
    try {
      out = TRANSFORMS[operation]!(text, timezone);
    } catch (e) {
      return failure("transform_text", `${operation}: ${clip(e instanceof Error ? e.message : "failed", 200)}`);
    }
    if (out.length > 50_000) return failure("transform_text", `the result has ${num(out.length)} characters, too long to return; send a shorter text`);
    // Not escaped: the exact characters are the answer. Only the closing tag is defused.
    return { content: `<transformed operation="${operation}">\n${out.replace(/<\/transformed/gi, "<\\/transformed")}\n</transformed>` };
  },
});

export const randomPickTool = defineTool({
  name: "random_pick",
  title: "Random choice",
  category: "utility",
  hint: "fair dice, coin flips, random numbers, picks, shuffles and UUIDs; never make one up",
  description: "Real randomness: a number in a range, dice, coin flips, picks from a list without repeats, a shuffled list, or UUIDs. Every call gives a new result. Not for passwords or keys: anything in a chat is stored.",
  input: {
    kind: z.enum(["number", "dice", "coin", "pick", "shuffle", "uuid"]),
    count: z.number().int().min(1).max(100).optional().describe("How many. Default 1. Not for shuffle."),
    min: z.number().int().min(-1e12).max(1e12).optional().describe("number: lowest value. Default 1."),
    max: z.number().int().min(-1e12).max(1e12).optional().describe("number: highest value, included. Default 100. dice: sides, default 6."),
    options: z.array(z.string().min(1).max(200)).min(1).max(500).optional().describe("pick and shuffle: the list."),
  },
  check: (i) =>
    (i.kind === "pick" || i.kind === "shuffle") && !i.options ? "options is required"
    : i.kind === "pick" && (i.count ?? 1) > i.options!.length ? "count is larger than the list"
    : i.kind === "dice" && (i.max ?? 6) < 2 ? "a die needs at least 2 sides"
    : i.kind === "number" && (i.min ?? 1) > (i.max ?? 100) ? "min is larger than max"
    : undefined,
  // Two identical requests are two rolls, so nothing here is ever a duplicate.
  dedupeKey: () => randomUUID(),
  label: (r) => `${r.kind ?? ""}${r.count ? ` x${r.count}` : ""}`,
  run: async ({ kind, count = 1, min = 1, max, options = [] }) => {
    const many = <T>(f: () => T) => Array.from({ length: count }, f);
    const shuffled = () => {
      const a = [...options];
      for (let i = a.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [a[i], a[j]] = [a[j]!, a[i]!];
      }
      return a;
    };
    let out: string;
    switch (kind) {
      case "number":
        out = many(() => randomInt(min, (max ?? 100) + 1)).join(", ");
        break;
      case "dice": {
        const rolls = many(() => randomInt(1, (max ?? 6) + 1));
        out = `${rolls.join(", ")}${count > 1 ? ` (total ${rolls.reduce((a, b) => a + b, 0)})` : ""}`;
        break;
      }
      case "coin":
        out = many(() => (randomInt(2) ? "heads" : "tails")).join(", ");
        break;
      case "uuid":
        out = many(() => randomUUID()).join("\n");
        break;
      case "pick":
        out = shuffled().slice(0, count).map(esc).join("\n");
        break;
      case "shuffle":
        out = shuffled().map((x, i) => `${i + 1}. ${esc(x)}`).join("\n");
    }
    return { content: block("random", { kind }, [out]) };
  },
});

const numbers = z.array(z.number().finite()).min(1).max(5000);
/** Hides binary noise (0.1 + 0.2) without touching real digits. */
const tidy = (n: number) => String(Number(n.toPrecision(15)));

export const statisticsTool = defineTool({
  name: "statistics",
  title: "Statistics",
  category: "utility",
  hint: "mean, median, spread, percentiles, correlation and trend of numbers in the chat (read_attachment does this for files)",
  description: "Exact statistics for a list of numbers: count, sum, mean, median, mode, min, max, standard deviation, quartiles. With y (same length) also the correlation and the best-fit line y = a + b*x. For a table in an uploaded file use read_attachment.",
  input: {
    values: numbers.describe("The numbers (x, when y is given)."),
    y: numbers.optional().describe("Second series, paired with values."),
    percentile: z.number().min(0).max(100).optional().describe("Also report this percentile."),
  },
  check: (i) => (i.y && i.y.length !== i.values.length ? `y has ${i.y.length} numbers, values has ${i.values.length}` : i.y && i.y.length < 2 ? "y needs at least 2 pairs" : undefined),
  label: (r) => (Array.isArray(r.values) ? `${r.values.length} numbers` : "a list of numbers"),
  run: async ({ values, y, percentile }) => {
    const describe = (xs: number[], name: string) => {
      const s = [...xs].sort((a, b) => a - b);
      const n = s.length;
      const sum = xs.reduce((a, b) => a + b, 0);
      const mean = sum / n;
      const ss = xs.reduce((a, b) => a + (b - mean) ** 2, 0);
      const at = (p: number) => {
        const k = (p / 100) * (n - 1);
        const lo = Math.floor(k);
        return s[lo]! + (s[Math.min(lo + 1, n - 1)]! - s[lo]!) * (k - lo);
      };
      const freq = new Map<number, number>();
      for (const x of xs) freq.set(x, (freq.get(x) ?? 0) + 1);
      const most = [...freq.values()].reduce((a, b) => Math.max(a, b), 0);
      const modes = most > 1 ? [...freq].filter(([, c]) => c === most).map(([v]) => v) : [];
      return {
        mean,
        ss,
        text: [
          `${name}count ${n}, sum ${tidy(sum)}, mean ${tidy(mean)}, median ${tidy(at(50))}, min ${tidy(s[0]!)}, max ${tidy(s[n - 1]!)}`,
          `standard deviation ${n > 1 ? tidy(Math.sqrt(ss / (n - 1))) : "n/a"} (sample), ${tidy(Math.sqrt(ss / n))} (population); quartiles ${tidy(at(25))} and ${tidy(at(75))}${percentile !== undefined ? `; percentile ${percentile}: ${tidy(at(percentile))}` : ""} (linear interpolation)`,
          `mode: ${modes.length ? `${modes.slice(0, 5).map(tidy).join(", ")} (${most} times each)` : "none, no value repeats"}`,
        ].join("\n"),
      };
    };
    const a = describe(values, y ? "x: " : "");
    const lines = [a.text];
    if (y) {
      const b = describe(y, "y: ");
      const cov = values.reduce((t, x, i) => t + (x - a.mean) * (y[i]! - b.mean), 0);
      lines.push(b.text);
      if (a.ss === 0) lines.push("no trend line: all x values are equal");
      else {
        const slope = cov / a.ss;
        lines.push(`best-fit line: y = ${tidy(b.mean - slope * a.mean)} + ${tidy(slope)} * x`);
        lines.push(b.ss === 0 ? "no correlation: all y values are equal" : `correlation r = ${(cov / Math.sqrt(a.ss * b.ss)).toFixed(4)} (r squared ${(cov ** 2 / (a.ss * b.ss)).toFixed(4)})`);
      }
    }
    return { content: block("statistics", {}, lines) };
  },
});
