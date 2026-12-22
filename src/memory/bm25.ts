const STOP = new Set(
  "a an the and or but in on at to for of is are was were be been with from as by it this that what when where who how my me your you do did does know remember".split(
    " ",
  ),
);

/** Technical names whose punctuation carries the meaning. */
const TECH_NAMES: [RegExp, string][] = [
  [/\bc\+\+/g, "cplusplus"],
  [/\bc#/g, "csharp"],
  [/\bf#/g, "fsharp"],
  [/(^|\s)\.net\b/g, "$1dotnet"],
];

const VOWEL = /[aeiouy]/;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/** Light suffix folding for ASCII words: "prices" / "pricing" / "priced" / "price" -> "pric". Not a dictionary stemmer. */
function stem(w: string): string {
  if (w.length <= 3 || w === "news" || !/^[a-z]+$/.test(w)) return w;
  let s = w;
  if (s.endsWith("ies") && s.length > 4) s = `${s.slice(0, -3)}y`;
  else if (s.endsWith("s") && !s.endsWith("ss") && !s.endsWith("us") && !s.endsWith("is")) s = s.slice(0, -1);
  for (const suffix of ["ing", "ed"]) {
    const base = s.slice(0, -suffix.length);
    if (s.endsWith(suffix) && base.length >= 3 && VOWEL.test(base)) {
      s = /([bdfgmnprt])\1$/.test(base) ? base.slice(0, -1) : base; // planning -> plan
      break;
    }
  }
  return s.length > 3 && s.endsWith("e") ? s.slice(0, -1) : s;
}

function normalizeToken(t: string): string {
  return stem(t.replace("favourite", "favorite").replace("colour", "color"));
}

/** Exact-wording key: same words in the same order, ignoring case and punctuation. Keeps "Model 3" and "Model S" apart. */
export function wordingKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}+#]+/gu, " ").trim();
}

/** Index terms of a text in any script. Languages written without spaces are cut into character pairs. */
export function tokenize(text: string): string[] {
  let t = text.normalize("NFKC").toLowerCase();
  for (const [re, name] of TECH_NAMES) t = t.replace(re, name);
  t = t.replace(/['’]s\b/g, "").replace(/['’]/g, "");
  const out: string[] = [];
  for (const [w] of t.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    if (CJK.test(w)) {
      const chars = [...w];
      if (chars.length === 1) out.push(w);
      for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i]! + chars[i + 1]!);
    } else if ((w.length > 1 || /\d/.test(w)) && !STOP.has(w)) out.push(normalizeToken(w));
  }
  return out;
}

/** BM25 over a fixed corpus. Corpus statistics are computed once, so scoring every document is linear, not quadratic. */
export class Bm25Index {
  private readonly tf: Map<string, number>[] = [];
  private readonly lengths: number[] = [];
  private readonly df = new Map<string, number>();
  private readonly avg: number;

  constructor(
    docs: string[],
    private readonly k1 = 1.2,
    private readonly b = 0.75,
  ) {
    let total = 0;
    for (const d of docs) {
      const terms = tokenize(d);
      const tf = new Map<string, number>();
      for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      this.tf.push(tf);
      this.lengths.push(terms.length);
      total += terms.length;
    }
    this.avg = total / Math.max(1, docs.length) || 1;
  }

  idf(term: string): number {
    const n = this.df.get(term) ?? 0;
    return Math.log(1 + (this.tf.length - n + 0.5) / (n + 0.5));
  }

  has(i: number, term: string): boolean {
    return this.tf[i]!.has(term);
  }

  score(terms: string[], i: number): number {
    const tf = this.tf[i]!;
    let score = 0;
    for (const term of terms) {
      const f = tf.get(term);
      if (!f) continue;
      score += this.idf(term) * ((f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * this.lengths[i]!) / this.avg)));
    }
    return score;
  }

  scores(query: string): number[] {
    const terms = tokenize(query);
    return this.tf.map((_, i) => this.score(terms, i));
  }
}

/** Score one document. To score many documents of one corpus build a Bm25Index instead. */
export function bm25Score(query: string, doc: string, corpusDocs: string[]): number {
  const terms = tokenize(query);
  if (terms.length === 0) return 0;
  const at = corpusDocs.indexOf(doc);
  if (at >= 0) return new Bm25Index(corpusDocs).score(terms, at);
  return new Bm25Index([...corpusDocs, doc]).score(terms, corpusDocs.length);
}

export const BM25_MATCH_THRESHOLD = 0.8;
export const BM25_THRESHOLD = BM25_MATCH_THRESHOLD;

export function rankBm25(query: string, docs: string[]): { scores: number[]; best: number } {
  const scores = new Bm25Index(docs).scores(query);
  return { scores, best: Math.max(0, ...scores) };
}
