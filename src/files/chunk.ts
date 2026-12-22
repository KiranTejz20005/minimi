import { Bm25Index, tokenize } from "../memory/bm25.js";
import type { Doc } from "./doc.js";

export type Chunk = {
  text: string;
  page?: number;
  sheet?: string;
  rowStart?: number;
  rowEnd?: number;
  /** char offset into the plain-text document */
  offset?: number;
};

const CHUNK_CHARS = 1000;

/** Split a block of text into <= CHUNK_CHARS pieces on line / sentence / space boundaries. */
export function splitText(text: string, size = CHUNK_CHARS): { text: string; offset: number }[] {
  const out: { text: string; offset: number }[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(text.length, i + size);
    if (end < text.length) {
      const window = text.slice(i, end);
      const cut = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(". "), window.lastIndexOf(" "));
      if (cut > size * 0.5) end = i + cut + 1;
    }
    const piece = text.slice(i, end).trim();
    if (piece) out.push({ text: piece, offset: i });
    i = end;
  }
  return out;
}

export function chunkDoc(doc: Doc): Chunk[] {
  const chunks: Chunk[] = [];
  if (doc.type === "pdf") {
    doc.pages.forEach((p, i) => {
      for (const c of splitText(p)) chunks.push({ text: c.text, page: i + 1, offset: c.offset });
    });
  } else if (doc.type === "text") {
    for (const c of splitText(doc.text)) chunks.push({ text: c.text, offset: c.offset });
  } else {
    for (const sh of doc.sheets) {
      let buf: string[] = [];
      let start = 2;
      let len = 0;
      const header = sh.rows[0] ?? [];
      const flush = (end: number) => {
        if (buf.length) chunks.push({ text: buf.join("\n"), sheet: sh.name, rowStart: start, rowEnd: end });
        buf = [];
        len = 0;
      };
      for (let r = 1; r < sh.rows.length; r++) {
        const line = sh.rows[r].map((v, c) => (v === "" ? "" : `${header[c] || `col${c + 1}`}: ${v}`)).filter(Boolean).join(" | ");
        if (!buf.length) start = r + 1;
        buf.push(line);
        len += line.length + 1;
        if (len >= CHUNK_CHARS || buf.length >= 25) flush(r + 1);
      }
      flush(sh.rows.length);
    }
  }
  return chunks;
}

export type Scored = { chunk: Chunk; score: number };

/**
 * BM25 over chunks (shared index, src/memory/bm25.ts). Falls back to a case-insensitive substring match when the query has
 * no indexable tokens (e.g. a single character or an id).
 */
export function searchChunks(chunks: Chunk[], query: string): Scored[] {
  const q = [...new Set(tokenize(query))];
  if (!q.length) {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    return chunks.filter((c) => c.text.toLowerCase().includes(needle)).map((chunk) => ({ chunk, score: 1 }));
  }
  const index = new Bm25Index(chunks.map((c) => c.text));
  return chunks
    .map((chunk, i) => ({ chunk, score: index.score(q, i) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
}
