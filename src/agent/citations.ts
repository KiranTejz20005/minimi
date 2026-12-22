import type {
  CitationRegistry,
  CitationSource,
} from "../search/types.js";

/** Fenced blocks (also one cut off at the end) and `inline code`, or a citation. Code comes first, so `arr[1]` is never a citation. */
const CODE_OR_CITE = /(^|\n)[ \t]*(```|~~~)[\s\S]*?(?:\n[ \t]*\2[^\n]*|$(?![\s\S]))|(?<!`)(`+)(?!`)(?:(?!\n\n)[\s\S])*?(?<!`)\3(?!`)|\[(\d+)\]/g;

export function citedNumbers(text: string): number[] {
  const seen = new Set<number>();
  for (const m of text.matchAll(CODE_OR_CITE)) {
    if (m[4] === undefined) continue;
    const n = Number(m[4]);
    if (Number.isFinite(n)) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b);
}

/** Remove citation markers that do not exist in the turn registry. Code is left exactly as written. */
export function stripInvalidCitations(
  text: string,
  valid: ReadonlySet<number>,
): string {
  return text.replace(CODE_OR_CITE, (full: string, _nl, _fence, _ticks, raw?: string) => {
    if (raw === undefined) return full;
    const n = Number(raw);
    return valid.has(n) ? `[${n}]` : "";
  });
}

export function collectSources(
  registry: CitationRegistry,
  cited: number[],
): CitationSource[] {
  const citedSet = new Set(cited);
  const out: CitationSource[] = [];
  for (const [n, src] of registry.sources) {
    if (citedSet.has(n)) out.push(src);
  }
  out.sort((a, b) => a.n - b.n);
  return out;
}

export type SourcesPayload = Record<
  string,
  { url: string; title: string; publishedAt: string | null }
>;

export function sourcesToPayload(
  sources: CitationSource[],
): SourcesPayload {
  const out: SourcesPayload = {};
  for (const s of sources) {
    out[String(s.n)] = {
      url: s.url,
      title: s.title,
      publishedAt: s.publishedAt,
    };
  }
  return out;
}
