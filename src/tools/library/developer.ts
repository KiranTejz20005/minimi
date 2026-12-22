import { runInNewContext } from "node:vm";
import { DateTime } from "luxon";
import { z } from "zod";
import { decodeEntities } from "../../discover/rss.js";
import { UNTRUSTED, block, clip, defineTool, escBody, failure, num } from "../define.js";
import { ApiError, esc, requestJson } from "../http-json.js";

const HOUR = 3600_000;
const query = z.string().trim().min(2).max(200);
const limit = z.number().int().min(1).max(10).optional().describe("How many results. Default 5.");
const date = (iso?: string | null) => (iso && DateTime.fromISO(iso).isValid ? DateTime.fromISO(iso, { zone: "utc" }).toFormat("d MMM yyyy") : "unknown date");
const notFound = (e: unknown) => e instanceof ApiError && e.status === 404;

type Repo = { full_name: string; description?: string | null; html_url: string; stargazers_count: number; forks_count: number; open_issues_count: number; language?: string | null; license?: { spdx_id?: string } | null; pushed_at?: string; archived?: boolean; topics?: string[] };

const repoLine = (r: Repo) =>
  `${esc(clip(r.description ?? "no description", 300))}\n${num(r.stargazers_count)} stars, ${num(r.forks_count)} forks, ${num(r.open_issues_count)} open issues and pull requests; ${esc(r.language ?? "no main language")}; licence ${esc(r.license?.spdx_id && r.license.spdx_id !== "NOASSERTION" ? r.license.spdx_id : "not detected")}; last push ${date(r.pushed_at)}${r.archived ? "; ARCHIVED (read-only)" : ""}`;

export const githubRepoTool = defineTool({
  name: "github_repo",
  title: "GitHub repository",
  category: "developer",
  hint: "stars, licence, activity and latest release of one public GitHub repository",
  description: "Facts about one public GitHub repository: description, stars, open issues, licence, last push, whether it is archived, and its latest release with notes. To read a file or the README pass its URL to fetch_url.",
  input: {
    repo: z
      .string()
      .trim()
      .transform((s) => s.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/\.git$/i, "").split(/[/?#]/).slice(0, 2).join("/"))
      .refine((s) => /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(s) && !/\/\.{1,2}$/.test(s), 'use "owner/name"')
      .describe('"owner/name" or the repository URL.'),
  },
  approval: "network",
  service: "GitHub",
  cacheTtlMs: HOUR,
  run: async ({ repo }, ctx) => {
    const [r, rel] = await Promise.all([
      requestJson<Repo>(`https://api.github.com/repos/${repo}`, { signal: ctx.signal }).catch((e) => {
        if (notFound(e)) return null;
        throw e;
      }),
      // Many repositories have no release; that must not hide the rest.
      requestJson<{ tag_name: string; name?: string; published_at?: string; body?: string; html_url: string }>(`https://api.github.com/repos/${repo}/releases/latest`, { signal: ctx.signal, maxBytes: 1_000_000 }).catch(() => null),
    ]);
    if (!r) return failure("github_repo", `no public repository "${repo}"`);
    return {
      label: r.full_name,
      content: block("github_repo", { note: UNTRUSTED }, [
        `[@0] ${esc(r.full_name)}\n${repoLine(r)}${r.topics?.length ? `\ntopics: ${esc(r.topics.slice(0, 12).join(", "))}` : ""}`,
        rel ? `[@1] latest release ${esc(rel.tag_name)}, ${date(rel.published_at)}\n${esc(clip(rel.body ?? "", 1500))}` : "no release found on GitHub",
      ]),
      sources: [{ url: r.html_url, title: r.full_name }, ...(rel ? [{ url: rel.html_url, title: `${r.full_name} ${rel.tag_name}`, publishedAt: rel.published_at }] : [])],
    };
  },
});

export const githubSearchTool = defineTool({
  name: "search_github",
  title: "Search GitHub",
  category: "developer",
  hint: "find public repositories by topic and language",
  description: "Find public GitHub repositories by keywords, optionally by programming language. Use github_repo when you already know the repository.",
  input: { query: query.describe("Keywords, not a sentence."), language: z.string().trim().regex(/^[A-Za-z0-9+#. -]{1,30}$/).optional(), sort: z.enum(["relevance", "stars", "updated"]).optional().describe("Default relevance."), limit },
  approval: "network",
  service: "GitHub",
  cacheTtlMs: HOUR,
  label: (r) => `${r.query ?? ""}${r.language ? ` (${r.language})` : ""}`,
  run: async ({ query: q, language, sort = "relevance", limit: n = 5 }, ctx) => {
    const params = new URLSearchParams({ q: `${q}${language ? ` language:"${language}"` : ""}`, per_page: String(n), ...(sort === "relevance" ? {} : { sort, order: "desc" }) });
    const r = await requestJson<{ total_count: number; items?: Repo[] }>(`https://api.github.com/search/repositories?${params}`, { signal: ctx.signal, maxBytes: 1_000_000 });
    const items = r.items ?? [];
    return {
      content: block("github_search", { query: q, language, sort, total: r.total_count, shown: items.length, note: UNTRUSTED }, items.length ? items.map((x, i) => `[@${i}] ${esc(x.full_name)}\n${repoLine(x)}`) : ["nothing found"]),
      sources: items.map((x) => ({ url: x.html_url, title: x.full_name })),
    };
  },
});

const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export const packageInfoTool = defineTool({
  name: "package_info",
  title: "Package info",
  category: "developer",
  hint: "latest version, licence, requirements and deprecation of an npm or PyPI package",
  description: "Current facts about an npm or PyPI package: latest version, licence, engine or Python requirement, dependencies, deprecation and (npm) weekly downloads. Use it instead of web_search or memory for \"latest version of X\".",
  input: { name: z.string().trim().min(1).max(214).describe('Exact package name: "@hono/node-server", "requests".'), registry: z.enum(["npm", "pypi"]) },
  check: ({ name, registry }) => ((registry === "npm" ? NPM_NAME : PYPI_NAME).test(name) ? undefined : `name: not a valid ${registry} package name`),
  approval: "network",
  service: "package registry",
  cacheTtlMs: HOUR / 2,
  label: (r) => `${r.name ?? ""} (${r.registry ?? ""})`,
  run: async ({ name, registry }, ctx) => {
    const list = (xs: string[]) => (xs.length ? `${esc(clip(xs.slice(0, 25).join(", "), 700))}${xs.length > 25 ? ` and ${xs.length - 25} more` : ""}` : "none");
    try {
      if (registry === "npm") {
        const path = name.replace("/", "%2f");
        const [p, dl] = await Promise.all([
          requestJson<{ name: string; version: string; description?: string; license?: unknown; engines?: Record<string, string>; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; deprecated?: string }>(`https://registry.npmjs.org/${path}/latest`, { signal: ctx.signal, maxBytes: 1_000_000 }),
          requestJson<{ downloads?: number }>(`https://api.npmjs.org/downloads/point/last-week/${name}`, { signal: ctx.signal }).catch(() => null),
        ]);
        return {
          label: `${p.name} ${p.version}`,
          content: block("package", { registry: "npm", name: p.name, latest: p.version, note: UNTRUSTED }, [
            `[@0] ${esc(clip(p.description ?? "no description", 300))}`,
            p.deprecated && `DEPRECATED: ${esc(clip(String(p.deprecated), 300))}`,
            `licence: ${esc(typeof p.license === "string" ? p.license : "not stated")}; needs: ${esc(Object.entries(p.engines ?? {}).map(([k, v]) => `${k} ${v}`).join(", ") || "not stated")}${dl?.downloads !== undefined ? `; ${num(dl.downloads)} downloads last week` : ""}`,
            `dependencies: ${list(Object.keys(p.dependencies ?? {}))}`,
            p.peerDependencies && `peer dependencies: ${list(Object.entries(p.peerDependencies).map(([k, v]) => `${k} ${v}`))}`,
          ]),
          sources: [{ url: `https://www.npmjs.com/package/${p.name}`, title: `${p.name} - npm` }],
        };
      }
      const { info: p, urls } = await requestJson<{ info: { name: string; version: string; summary?: string; license?: string | null; license_expression?: string | null; requires_python?: string | null; requires_dist?: string[] | null; yanked?: boolean; classifiers?: string[] }; urls?: { upload_time_iso_8601?: string }[] }>(
        `https://pypi.org/pypi/${name}/json`,
        { signal: ctx.signal, maxBytes: 12_000_000 }, // carries every release ever made
      );
      const licence = p.license_expression || p.classifiers?.find((c) => c.startsWith("License ::"))?.split("::").at(-1)?.trim() || p.license || "not stated";
      const deps = (p.requires_dist ?? []).filter((d) => !/;.*\bextra\b/.test(d)).map((d) => d.split(";")[0]!.trim());
      return {
        label: `${p.name} ${p.version}`,
        content: block("package", { registry: "pypi", name: p.name, latest: p.version, released: urls?.[0]?.upload_time_iso_8601 ? date(urls[0].upload_time_iso_8601) : undefined, note: UNTRUSTED }, [
          `[@0] ${esc(clip(p.summary ?? "no description", 300))}`,
          p.yanked && "this release was YANKED",
          `licence: ${esc(clip(licence, 80))}; needs Python: ${esc(p.requires_python || "not stated")}`,
          `dependencies: ${list(deps)}`,
        ]),
        sources: [{ url: `https://pypi.org/project/${p.name}/`, title: `${p.name} - PyPI` }],
      };
    } catch (e) {
      if (notFound(e)) return failure("package_info", `no package "${name}" on ${registry}`);
      throw e;
    }
  },
});

type Vuln = { id: string; summary?: string; details?: string; aliases?: string[]; published?: string; database_specific?: { severity?: string }; affected?: { package?: { name?: string }; ranges?: { type?: string; events?: { fixed?: string }[] }[] }[] };

export const vulnerabilitiesTool = defineTool({
  name: "check_vulnerabilities",
  title: "Vulnerability check",
  category: "developer",
  hint: "known security advisories for a package at an exact version",
  description: "Known security advisories (OSV: GitHub advisories, PyPA, RustSec...) that affect one exact version of an open-source package, with severity and the fixed version. No result means none is recorded, not that the package is safe.",
  input: {
    package: z.string().trim().min(1).max(214).regex(/^[^\s<>"'`]+$/, "a package name").describe('Exact name; for Maven "group:artifact".'),
    ecosystem: z.enum(["npm", "PyPI", "Go", "crates.io", "Maven", "RubyGems", "NuGet", "Packagist"]),
    version: z.string().trim().min(1).max(60).regex(/^[^\s<>^~*|]+$/, "an exact version, not a range"),
  },
  approval: "network",
  service: "OSV",
  cacheTtlMs: HOUR,
  label: (r) => `${r.package ?? ""} ${r.version ?? ""}`,
  run: async ({ package: name, ecosystem, version }, ctx) => {
    const r = await requestJson<{ vulns?: Vuln[]; next_page_token?: string } | null>("https://api.osv.dev/v1/query", { signal: ctx.signal, body: { package: { name, ecosystem }, version }, maxBytes: 4_000_000 });
    const rank = (v: Vuln) => ["CRITICAL", "HIGH", "MODERATE", "MEDIUM", "LOW"].indexOf((v.database_specific?.severity ?? "").toUpperCase());
    const order = (v: Vuln) => (rank(v) < 0 ? 9 : rank(v));
    const all = [...(r?.vulns ?? [])].sort((a, b) => order(a) - order(b));
    const vulns = all.slice(0, 15);
    return {
      content: block("vulnerabilities", { package: name, ecosystem, version, count: `${all.length}${r?.next_page_token ? " or more" : ""}`, shown: vulns.length, source: "OSV.dev", note: UNTRUSTED }, vulns.length ? vulns.map((v, i) => {
        const fixed = [...new Set((v.affected ?? []).filter((a) => !a.package?.name || a.package.name.toLowerCase() === name.toLowerCase()).flatMap((a) => a.ranges ?? []).filter((x) => x.type !== "GIT").flatMap((x) => x.events ?? []).map((e) => e.fixed).filter(Boolean))];
        const cve = v.aliases?.filter((a) => a.startsWith("CVE-")).join(", ");
        return `[@${i}] ${esc(v.id)}${cve ? ` (${esc(cve)})` : ""}, severity ${esc((v.database_specific?.severity ?? "not stated").toLowerCase())}, published ${date(v.published)}: ${esc(clip(v.summary ?? v.details ?? "no summary", 300))}; fixed in ${esc(fixed.join(", ") || "no fixed version listed")}`;
      }) : ["no advisory recorded for this version (check the spelling of the package name)"]),
      sources: vulns.map((v) => ({ url: `https://osv.dev/vulnerability/${encodeURIComponent(v.id)}`, title: `${v.id}: ${clip(v.summary ?? name, 120)}`, publishedAt: v.published })),
    };
  },
});

export const stackOverflowTool = defineTool({
  name: "search_stackoverflow",
  title: "Stack Overflow",
  category: "developer",
  hint: "existing Stack Overflow questions about an error or programming problem",
  description: "Search Stack Overflow questions. Gives title, score, whether an answer was accepted, tags and link; pass the link to fetch_url to read the answers. Put the key part of the error message in query, without file paths or private names.",
  input: { query, tag: z.string().trim().toLowerCase().regex(/^[a-z0-9.+#-]{1,35}$/, "one tag such as python or node.js").optional(), limit },
  approval: "network",
  service: "Stack Exchange",
  cacheTtlMs: 6 * HOUR,
  label: (r) => String(r.query ?? ""),
  run: async ({ query: q, tag, limit: n = 5 }, ctx) => {
    const params = new URLSearchParams({ order: "desc", sort: "relevance", q, site: "stackoverflow", pagesize: String(n), ...(tag ? { tagged: tag } : {}) });
    const r = await requestJson<{ items?: { title: string; link: string; score: number; answer_count: number; accepted_answer_id?: number; tags?: string[]; creation_date: number; last_activity_date: number }[] }>(
      `https://api.stackexchange.com/2.3/search/advanced?${params}`,
      { signal: ctx.signal },
    );
    const items = (r.items ?? []).filter((x) => /^https:\/\/stackoverflow\.com\//.test(x.link));
    return {
      content: block("stackoverflow", { query: q, tag, count: items.length, note: UNTRUSTED }, items.length ? items.map((x, i) =>
        `[@${i}] ${esc(decodeEntities(x.title))}; score ${x.score}, ${x.answer_count} answers${x.accepted_answer_id ? ", one accepted" : ""}; ${esc((x.tags ?? []).join(", "))}; asked ${date(new Date(x.creation_date * 1000).toISOString())}; ${esc(x.link)}`,
      ) : ["nothing found; try fewer words"]),
      sources: items.map((x) => ({ url: x.link, title: `${decodeEntities(x.title)} - Stack Overflow`, publishedAt: new Date(x.creation_date * 1000).toISOString() })),
    };
  },
});

const REGEX_BUDGET_MS = 200;

export const testRegexTool = defineTool({
  name: "test_regex",
  title: "Test a regular expression",
  category: "developer",
  hint: "run a JavaScript regular expression on sample text before recommending it",
  description: "Run a JavaScript regular expression on text and get the matches, positions and groups, or the replaced text. Use it to check a pattern before giving it to the user. JavaScript syntax only: no (?i) inline flags, possessive quantifiers or \\A \\z.",
  input: {
    pattern: z.string().min(1).max(1000).describe("The pattern without slashes."),
    flags: z.string().regex(/^[dgimsuvy]*$/, "only d g i m s u v y").refine((f) => new Set(f).size === f.length, "a flag is repeated").optional().describe('Default "g".'),
    text: z.string().max(20_000),
    replacement: z.string().max(2000).optional().describe("Also return the text with matches replaced ($1, $<name> work)."),
  },
  label: (r) => `/${r.pattern ?? ""}/${r.flags ?? "g"}`,
  run: async ({ pattern, flags = "g", text, replacement }) => {
    // The pattern is the model's: a backtracking one must not freeze the server, and only V8's own watchdog can stop a regex.
    // Everything goes in as JSON text and comes out as JSON text, so no object is shared with the context.
    const source = `
      const { pattern, flags, text, replacement } = JSON.parse(${JSON.stringify(JSON.stringify({ pattern, flags, text, replacement }))});
      const re = new RegExp(pattern, flags);
      const out = [];
      let total = 0;
      const all = flags.includes("g") || flags.includes("y") ? text.matchAll(flags.includes("g") ? re : new RegExp(pattern, flags + "g")) : [re.exec(text)].filter(Boolean);
      for (const m of all) { total++; if (out.length < 50) out.push({ i: m.index, m: m[0], g: m.slice(1).map((x) => x ?? null), n: m.groups ? { ...m.groups } : null }); }
      JSON.stringify({ total, out, replaced: replacement === undefined ? undefined : text.replace(re, replacement).slice(0, 20000) });`;
    let r: { total: number; out: { i: number; m: string; g: (string | null)[]; n: Record<string, string> | null }[]; replaced?: string };
    try {
      r = JSON.parse(String(runInNewContext(source, Object.create(null), { timeout: REGEX_BUDGET_MS })));
    } catch (e) {
      const err = e as { code?: string; message?: string };
      return failure("test_regex", err.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ? `the pattern was still running after ${REGEX_BUDGET_MS} ms on this text (catastrophic backtracking); rewrite it without nested or overlapping repetition` : clip(err.message ?? "invalid pattern", 300));
    }
    return {
      content: block("regex_result", { pattern, flags, matches: r.total, shown: r.out.length }, [
        ...r.out.map((m) => `at ${m.i}: ${escBody(JSON.stringify(clip(m.m, 300)))}${m.g.length ? `; groups ${escBody(JSON.stringify(m.g.map((x) => (x === null ? null : clip(x, 200)))))}` : ""}${m.n ? `; named ${escBody(clip(JSON.stringify(m.n), 500))}` : ""}`),
        r.replaced !== undefined && `replaced text:\n${escBody(r.replaced)}`,
      ]),
    };
  },
});
