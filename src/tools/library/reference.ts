import { DateTime } from "luxon";
import { z } from "zod";
import { getClock } from "../../clock.js";
import { decodeEntities, htmlToText } from "../../discover/rss.js";
import { UNTRUSTED, block, clip, defineTool, failure, num } from "../define.js";
import { esc, requestJson } from "../http-json.js";

const HOUR = 3600_000;
const plain = (html: string) => htmlToText(html).text;
const query = z.string().trim().min(2).max(200);
const limit = (dflt: number) => z.number().int().min(1).max(10).optional().describe(`How many results. Default ${dflt}.`);

export const wikipediaTool = defineTool({
  name: "wikipedia",
  title: "Wikipedia",
  category: "reference",
  hint: "background on a person, place, concept or historical event; citable",
  description:
    "Search Wikipedia and get the opening section of the best matching articles. Good for definitions, history, biographies and science. For news, prices or anything that changed recently use web_search. For the full article pass its URL to fetch_url.",
  input: {
    query: query.describe('Topic or article title: "Battle of Plassey", "CRISPR".'),
    lang: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/, "a Wikipedia language code such as en, hi or de").optional().describe("Wikipedia language code. Default en."),
    limit: z.number().int().min(1).max(5).optional().describe("How many articles. Default 2."),
  },
  approval: "network",
  service: "Wikipedia",
  cacheTtlMs: 6 * HOUR,
  label: (r) => String(r.query ?? ""),
  run: async ({ query: q, lang = "en", limit: n = 2 }, ctx) => {
    const params = new URLSearchParams({
      action: "query", format: "json", generator: "search", gsrsearch: q, gsrlimit: String(n), prop: "extracts|info|description",
      exintro: "1", explaintext: "1", exchars: "1200", exlimit: "max", inprop: "url", redirects: "1",
    });
    const r = await requestJson<{ query?: { pages?: Record<string, { index?: number; title: string; extract?: string; description?: string; fullurl?: string; touched?: string }> } }>(
      `https://${lang}.wikipedia.org/w/api.php?${params}`,
      { signal: ctx.signal },
    );
    const pages = Object.values(r.query?.pages ?? {}).sort((a, b) => (a.index ?? 99) - (b.index ?? 99)).filter((p) => p.fullurl);
    if (!pages.length) return { content: block("wikipedia", { query: q, count: 0 }, ["no article found"]) };
    return {
      content: block("wikipedia", { query: q, lang, count: pages.length, note: UNTRUSTED }, pages.map((p, i) => `[@${i}] ${esc(p.title)}${p.description ? ` (${esc(p.description)})` : ""}\n${esc(p.fullurl!)}\n${esc((p.extract ?? "").trim() || "no summary")}`)),
      sources: pages.map((p) => ({ url: p.fullurl!, title: `${p.title} - Wikipedia` })),
    };
  },
});

export const defineWordTool = defineTool({
  name: "define_word",
  title: "Dictionary",
  category: "reference",
  hint: "dictionary entry of an English word: meanings, pronunciation, synonyms",
  description: "Dictionary entry for one English word: pronunciation, meanings by part of speech, examples, synonyms and antonyms (from Wiktionary). Only needed when the user wants a dictionary entry or a rare word.",
  input: { word: z.string().trim().min(1).max(60).regex(/^[\p{L}][\p{L}\p{M}' -]*$/u, "one English word") },
  approval: "network",
  service: "dictionaryapi.dev",
  cacheTtlMs: 24 * HOUR,
  run: async ({ word }, ctx) => {
    type Entry = { word: string; phonetic?: string; phonetics?: { text?: string }[]; meanings?: { partOfSpeech: string; definitions: { definition: string; example?: string }[]; synonyms?: string[]; antonyms?: string[] }[] };
    let entries: Entry[];
    try {
      entries = await requestJson<Entry[]>(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`, { signal: ctx.signal });
    } catch (e) {
      if ((e as { status?: number }).status === 404) return failure("define_word", `no dictionary entry for "${word}"`);
      throw e;
    }
    const sound = entries.flatMap((e) => [e.phonetic, ...(e.phonetics ?? []).map((p) => p.text)]).find(Boolean);
    return {
      content: block("dictionary", { word: entries[0]?.word ?? word, pronunciation: sound, source: "Wiktionary via dictionaryapi.dev", note: UNTRUSTED }, entries.slice(0, 3).flatMap((e) => (e.meanings ?? []).slice(0, 5)).map((m) =>
        [
          esc(m.partOfSpeech),
          ...m.definitions.slice(0, 4).map((d, i) => `${i + 1}. ${esc(clip(d.definition, 300))}${d.example ? ` e.g. "${esc(clip(d.example, 200))}"` : ""}`),
          m.synonyms?.length ? `synonyms: ${esc(m.synonyms.slice(0, 8).join(", "))}` : "",
          m.antonyms?.length ? `antonyms: ${esc(m.antonyms.slice(0, 8).join(", "))}` : "",
        ].filter(Boolean).join("\n"),
      )),
    };
  },
});

type Work = { title?: string[]; author?: { given?: string; family?: string; name?: string }[]; DOI: string; issued?: { "date-parts"?: (number | null)[][] }; "container-title"?: string[]; "is-referenced-by-count"?: number; type?: string; abstract?: string };

export const papersTool = defineTool({
  name: "search_papers",
  title: "Research papers",
  category: "reference",
  hint: "published research: title, authors, year, journal, citation count, DOI",
  description: "Search scholarly works by topic, title or author (Crossref: journals, conference papers, books). Gives titles, authors, year, venue, citations and DOI, with an abstract when the publisher supplies one. arXiv-only preprints are mostly missing: use web_search for those. Never state findings that the abstract does not show.",
  input: {
    query: query.describe('Topic, title or author: "microplastics human blood".'),
    from_year: z.number().int().min(1800).max(2100).optional().describe("Only works published in or after this year."),
    sort: z.enum(["relevance", "most_cited", "newest"]).optional().describe("Order of the most relevant matches. Default relevance."),
    limit: limit(5),
  },
  approval: "network",
  service: "Crossref",
  timeoutMs: 25_000,
  cacheTtlMs: 6 * HOUR,
  label: (r) => String(r.query ?? ""),
  run: async ({ query: q, from_year, sort = "relevance", limit: n = 5 }, ctx) => {
    const params = new URLSearchParams({
      "query.bibliographic": q,
      // Ordering the whole index by citations would bury the topic: take the best matches, then order those.
      rows: String(sort === "relevance" ? n : 25),
      select: "title,author,DOI,issued,container-title,is-referenced-by-count,type,abstract",
      ...(from_year ? { filter: `from-pub-date:${from_year}` } : {}),
    });
    const r = await requestJson<{ message?: { items?: Work[] } }>(`https://api.crossref.org/works?${params}`, { signal: ctx.signal, timeoutMs: 22_000, maxBytes: 1_500_000 });
    const year = (w: Work) => w.issued?.["date-parts"]?.[0]?.[0] ?? null;
    let works = (r.message?.items ?? []).filter((w) => w.title?.[0] && w.DOI);
    if (sort === "most_cited") works = works.sort((a, b) => (b["is-referenced-by-count"] ?? 0) - (a["is-referenced-by-count"] ?? 0));
    if (sort === "newest") works = works.sort((a, b) => (year(b) ?? 0) - (year(a) ?? 0));
    works = works.slice(0, n);
    if (!works.length) return { content: block("papers", { query: q, count: 0 }, ["nothing found"]) };
    const who = (w: Work) => {
      const names = (w.author ?? []).map((a) => a.name ?? [a.given, a.family].filter(Boolean).join(" ")).filter(Boolean);
      return names.length > 4 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
    };
    const title = (w: Work) => plain(w.title![0]!);
    return {
      content: block("papers", { query: q, sort, count: works.length, source: "Crossref", note: UNTRUSTED }, works.map((w, i) =>
        [
          `[@${i}] ${esc(title(w))}`,
          `${esc(who(w) || "authors not listed")}; ${year(w) ?? "year not listed"}; ${esc(plain(w["container-title"]?.[0] ?? "") || w.type || "")}; cited by ${num(w["is-referenced-by-count"] ?? 0)}; https://doi.org/${esc(w.DOI)}`,
          w.abstract ? `abstract: ${esc(clip(plain(w.abstract), 700))}` : "",
        ].filter(Boolean).join("\n"),
      )),
      sources: works.map((w) => ({ url: `https://doi.org/${w.DOI}`, title: title(w), publishedAt: year(w) ? `${year(w)}-01-01` : null })),
    };
  },
});

export const booksTool = defineTool({
  name: "search_books",
  title: "Books",
  category: "reference",
  hint: "books by title, author or subject, with first publication year and rating",
  description: "Search Open Library for books by title, author or subject. Gives author, first publication year, number of editions and reader rating.",
  input: { query: query.describe('Title, author or subject: "dune", "books by Toni Morrison".'), author: z.string().trim().min(2).max(80).optional(), limit: limit(5) },
  approval: "network",
  service: "Open Library",
  cacheTtlMs: 6 * HOUR,
  label: (r) => String(r.query ?? ""),
  run: async ({ query: q, author, limit: n = 5 }, ctx) => {
    const params = new URLSearchParams({ q, limit: String(n), fields: "title,author_name,first_publish_year,key,ratings_average,ratings_count,edition_count", ...(author ? { author } : {}) });
    const r = await requestJson<{ docs?: { title: string; author_name?: string[]; first_publish_year?: number; key: string; ratings_average?: number; ratings_count?: number; edition_count?: number }[] }>(
      `https://openlibrary.org/search.json?${params}`,
      { signal: ctx.signal, timeoutMs: 12_000 },
    );
    const docs = (r.docs ?? []).filter((d) => /^\/works\/OL\w+$/.test(d.key));
    return {
      content: block("books", { query: q, author, count: docs.length, source: "Open Library", note: UNTRUSTED }, docs.length ? docs.map((d, i) =>
        `[@${i}] ${esc(d.title)}, ${esc((d.author_name ?? ["unknown author"]).slice(0, 3).join(", "))}; first published ${d.first_publish_year ?? "unknown"}; ${d.edition_count ?? 0} editions${d.ratings_average ? `; rated ${d.ratings_average.toFixed(1)}/5${d.ratings_count ? ` by ${d.ratings_count}` : ""}` : ""}`,
      ) : ["nothing found"]),
      sources: docs.map((d) => ({ url: `https://openlibrary.org${d.key}`, title: `${d.title} - Open Library` })),
    };
  },
});

export const hackerNewsTool = defineTool({
  name: "search_hacker_news",
  title: "Hacker News",
  category: "reference",
  hint: "what developers discussed on Hacker News: stories with points and comments",
  description: "Search Hacker News stories. Gives title, link, points, number of comments and date. Good for developer opinion on a tool or launch; not a source of record for facts.",
  input: {
    query: query,
    sort: z.enum(["relevance", "newest"]).optional().describe("Default relevance."),
    days: z.number().int().min(1).max(3650).optional().describe("Only stories from the last N days."),
    min_points: z.number().int().min(0).max(5000).optional(),
    limit: limit(5),
  },
  approval: "network",
  service: "Hacker News search",
  cacheTtlMs: 15 * 60_000,
  label: (r) => String(r.query ?? ""),
  run: async ({ query: q, sort = "relevance", days, min_points, limit: n = 5 }, ctx) => {
    const filters = [
      days ? `created_at_i>${Math.floor(getClock().now().getTime() / 1000) - days * 86_400}` : "",
      min_points ? `points>=${min_points}` : "",
    ].filter(Boolean);
    const params = new URLSearchParams({ query: q, tags: "story", hitsPerPage: String(n), attributesToHighlight: "", ...(filters.length ? { numericFilters: filters.join(",") } : {}) });
    const r = await requestJson<{ hits?: { objectID: string; title?: string; url?: string; points?: number; num_comments?: number; created_at: string; author?: string }[] }>(
      `https://hn.algolia.com/api/v1/${sort === "newest" ? "search_by_date" : "search"}?${params}`,
      { signal: ctx.signal, maxBytes: 1_000_000 },
    );
    const hits = (r.hits ?? []).filter((h) => h.title && /^\d+$/.test(h.objectID));
    return {
      content: block("hacker_news", { query: q, sort, count: hits.length, note: UNTRUSTED }, hits.length ? hits.map((h, i) =>
        `[@${i}] ${esc(decodeEntities(h.title!))}; ${h.points ?? 0} points, ${h.num_comments ?? 0} comments, ${DateTime.fromISO(h.created_at, { zone: "utc" }).toFormat("d MMM yyyy")}; discussion https://news.ycombinator.com/item?id=${h.objectID}${h.url ? `; links to ${esc(clip(h.url, 300))}` : ""}`,
      ) : ["nothing found"]),
      sources: hits.map((h) => ({ url: `https://news.ycombinator.com/item?id=${h.objectID}`, title: `${decodeEntities(h.title!)} | Hacker News`, publishedAt: h.created_at })),
    };
  },
});
