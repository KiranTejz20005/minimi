import { DateTime } from "luxon";
import { z } from "zod";
import { getClock } from "../../clock.js";
import { parseFeed, safeHttpUrl } from "../../discover/rss.js";
import { UNTRUSTED, block, clip, defineTool, failure } from "../define.js";
import { needsPrivateApproval } from "../fetch-url.js";
import { esc, requestJson } from "../http-json.js";
import { safeFetch } from "../safe-fetch.js";

const pageUrl = z.string().trim().min(4).max(2000).transform((s) => (/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`)).refine((s) => {
  try {
    return ["http:", "https:"].includes(new URL(s).protocol);
  } catch {
    return false;
  }
}, "an http(s) address");

/** The feed a web page advertises in its head, if any. */
export function feedLinkIn(html: string, base: string): string | null {
  for (const [tag] of html.slice(0, 200_000).matchAll(/<link\b[^>]{0,1000}>/gi)) {
    if (!/\btype\s*=\s*["']?application\/(?:rss|atom)\+xml/i.test(tag)) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const url = safeHttpUrl(href?.[1] ?? href?.[2] ?? href?.[3], base);
    if (url) return url;
  }
  return null;
}

export const readFeedTool = defineTool({
  name: "read_feed",
  title: "Read a feed",
  category: "web",
  hint: "the newest posts of one blog, podcast or news site, from its RSS or Atom feed",
  description: "Latest entries of one site from its RSS or Atom feed: title, date, link, summary. Give the feed address or just the site's address, and the feed is looked up. Pass an entry's link to fetch_url to read it in full.",
  input: {
    url: pageUrl.describe("Feed or site address."),
    contains: z.string().trim().min(2).max(100).optional().describe("Only entries whose title or summary contains this text."),
    limit: z.number().int().min(1).max(25).optional().describe("Default 10."),
  },
  approval: "network",
  needsApproval: (i) => needsPrivateApproval(i.url),
  timeoutMs: 25_000,
  cacheTtlMs: 10 * 60_000,
  label: (r) => String(r.url ?? ""),
  run: async ({ url, contains, limit = 10 }, ctx) => {
    const get = async (u: string) => {
      const r = await safeFetch(u, { signal: ctx.signal, timeoutMs: 12_000, maxBytes: 3_000_000, headers: { Accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/html;q=0.8, */*;q=0.5" } });
      if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
      return { url: r.url, text: r.body.toString("utf8") };
    };
    const fetchedAt = getClock().now().toISOString();
    const parse = (d: { url: string; text: string }) => {
      try {
        return parseFeed(d.text, { baseUrl: d.url, fetchedAt, maxItems: 200 });
      } catch {
        return null;
      }
    };
    let doc = await get(url);
    let feed = parse(doc);
    if (!feed?.format) {
      const link = feedLinkIn(doc.text, doc.url);
      if (!link) return failure("read_feed", "this address is not a feed and the page does not name one; use fetch_url to read the page");
      doc = await get(link);
      feed = parse(doc);
      if (!feed?.format) return failure("read_feed", "the site's feed could not be read; use fetch_url on the page instead");
    }
    const needle = contains?.toLowerCase();
    const items = feed.items.filter((x) => !needle || `${x.title} ${x.summary}`.toLowerCase().includes(needle)).slice(0, limit);
    // The parser fills in the fetch time for entries without a date: that is not the entry's date.
    const dated = (at: string) => at !== fetchedAt;
    return {
      label: feed.title || url,
      content: block("feed", { title: clip(feed.title, 200), url: doc.url, contains, entries_in_feed: feed.items.length, shown: items.length, note: UNTRUSTED }, items.length ? items.map((x, i) =>
        `[@${i}] ${esc(x.title)}; ${dated(x.publishedAt) ? DateTime.fromISO(x.publishedAt, { zone: "utc" }).toFormat("d MMM yyyy") : "no date given"}; ${esc(x.url)}${x.summary ? `\n${esc(clip(x.summary, 300))}` : ""}`,
      ) : ["no matching entry"]),
      sources: items.map((x) => ({ url: x.url, title: x.title, publishedAt: dated(x.publishedAt) ? x.publishedAt : null })),
    };
  },
});

export const archivedPageTool = defineTool({
  name: "find_archived_page",
  title: "Archived page",
  category: "web",
  hint: "an older copy of a web page (Wayback Machine), when a page is gone or for what it said before",
  description: "Find the Wayback Machine copy of a page closest to a date. Gives the copy's address and date: pass that address to fetch_url to read it. Use it for dead links and for what a page used to say.",
  input: { url: pageUrl, date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD").optional().describe("Closest copy to this day. Default: the newest.") },
  approval: "network",
  needsApproval: (i) => needsPrivateApproval(i.url),
  service: "Internet Archive",
  timeoutMs: 20_000,
  cacheTtlMs: 3600_000,
  label: (r) => `${r.url ?? ""}${r.date ? ` around ${r.date}` : ""}`,
  run: async ({ url, date }, ctx) => {
    const page = new URL(url);
    page.username = page.password = ""; // a login in the address is nobody else's business
    const q = new URLSearchParams({ url: page.href, timestamp: (date ?? getClock().now().toISOString().slice(0, 10)).replace(/-/g, "") });
    const r = await requestJson<{ archived_snapshots?: { closest?: { available?: boolean; url?: string; timestamp?: string; status?: string } } }>(`https://archive.org/wayback/available?${q}`, { signal: ctx.signal, timeoutMs: 15_000 });
    const hit = r.archived_snapshots?.closest;
    const copy = hit?.url?.replace(/^http:/, "https:");
    if (!hit?.available || !copy?.startsWith("https://web.archive.org/")) return failure("find_archived_page", "the Internet Archive reports no copy of this page");
    const at = DateTime.fromFormat(hit.timestamp ?? "", "yyyyMMddHHmmss", { zone: "utc" });
    return { content: block("archived_page", { original: page.href, archived: at.isValid ? at.toFormat("d MMM yyyy") : hit.timestamp, status: hit.status, source: "Internet Archive" }, [`copy: ${esc(copy)}`]) };
  },
});
