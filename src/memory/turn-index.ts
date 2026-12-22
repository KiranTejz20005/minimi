import type { DatabaseSync } from "node:sqlite";
import { tokenize, wordingKey } from "./bm25.js";
import { coverage, synonymsOf, topicTerms } from "./relevance.js";

/**
 * Full-text index over finished turns (FTS5). Triggers in schema.sql mark a turn dirty whenever its text, topic or status
 * changes, and dirty turns are (re)indexed just before a search. No writer has to know the index exists, and databases
 * created before it are filled on first use. Text is stored pre-tokenized so SQLite and the re-ranker agree on terms.
 */

export type TurnSearchOptions = {
  query: string;
  /** Inclusive local dates (YYYY-MM-DD). */
  start?: string;
  end?: string;
  excludeTurnIds?: readonly string[];
  excludeConversationId?: string;
  /** Turns of this project get a small boost. */
  projectId?: string | null;
  /** Only messages where the user stated something (not their questions). */
  statementsOnly?: boolean;
  /** Minimum share of the topic a turn must cover (0..1). */
  minConfidence?: number;
  /** A query made only of filler words ("new year plan"): search for those words instead of nothing. */
  allWords?: boolean;
  /** When nothing reaches minConfidence, return the best match if it stands out (marked `possible`). */
  allowPossible?: boolean;
  /** Extra words for the topic from outside the query (e.g. model-suggested synonyms). They count like synonyms. */
  related?: readonly string[];
  limit?: number;
  now?: Date;
};

export type TurnHit = {
  id: string;
  /** Share of the query's topic found in the turn, 0..1. Independent of how much history exists. */
  confidence: number;
  /** Ranking score: confidence plus keyword strength, recency and project. */
  score: number;
  /** Below the threshold but clearly ahead of everything else: worth offering, not worth asserting. */
  possible?: true;
};

export const MIN_CONFIDENCE = 0.5;
/** A `possible` match covers at least this much of the topic, and this many times more than the runner-up. */
const POSSIBLE_CONFIDENCE = 0.34;
const POSSIBLE_LEAD = 1.4;
/** A weaker match still counts when nothing else comes close. */
const LONE_CONFIDENCE = 0.27;
const LONE_LEAD = 2;
const CANDIDATES = 80;
const SYNC_BATCH = 500;

const isQuestion = (q: string) =>
  /[?？]\s*$/.test(q.trim()) || /^(what|who|when|where|why|how|which|do|does|did|can|could|is|are|tell|remind)\b/i.test(q.trim());

function parseEntities(raw: string | null): string {
  try {
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(v) ? v.join(" ") : "";
  } catch {
    return "";
  }
}

type Source = { rid: number; status: string; q: string; a: string | null; topic: string | null; entities: string | null };

/** Bring the index up to date. Cheap when nothing changed (one indexed lookup). */
export function syncTurnIndex(db: DatabaseSync): number {
  const dirty = db.prepare(
    `SELECT i.rid, t.status, um.content AS q, am.content AS a, t.topic, t.entities
     FROM turn_index i JOIN turns t ON t.id = i.turn_id
     JOIN messages um ON um.id = t.user_message_id
     LEFT JOIN messages am ON am.id = t.assistant_message_id
     WHERE i.dirty = 1 LIMIT ${SYNC_BATCH}`,
  );
  const missing = db.prepare(`INSERT OR IGNORE INTO turn_index (turn_id, dirty) SELECT id, 1 FROM turns WHERE id NOT IN (SELECT turn_id FROM turn_index)`);
  const counts = db.prepare(`SELECT (SELECT COUNT(*) FROM turns) AS t, (SELECT COUNT(*) FROM turn_index) AS i`).get() as { t: number; i: number };
  if (counts.t !== counts.i) missing.run();
  const del = db.prepare(`DELETE FROM turns_fts WHERE rowid = ?`);
  const ins = db.prepare(`INSERT INTO turns_fts (rowid, question, answer, topic) VALUES (?, ?, ?, ?)`);
  const done = db.prepare(`UPDATE turn_index SET dirty = 0 WHERE rid = ?`);
  let n = 0;
  for (;;) {
    const rows = dirty.all() as Source[];
    if (!rows.length) return n;
    const own = !db.isTransaction;
    if (own) db.exec("BEGIN");
    try {
      for (const r of rows) {
        del.run(r.rid);
        // Unfinished, failed and cancelled turns are not memories.
        if (r.status === "ok" && r.a !== null) {
          ins.run(r.rid, tokenize(r.q).join(" "), tokenize(r.a).join(" "), tokenize(`${r.topic ?? ""} ${parseEntities(r.entities)}`).join(" "));
        }
        done.run(r.rid);
      }
      if (own) db.exec("COMMIT");
    } catch (e) {
      if (own) db.exec("ROLLBACK");
      throw e;
    }
    n += rows.length;
  }
}

const quote = (t: string) => `"${t.replace(/"/g, '""')}"`;

/** Ranked past turns about a topic. Empty when the query has no topic words or nothing covers enough of the topic. */
export function searchTurns(db: DatabaseSync, opts: TurnSearchOptions): TurnHit[] {
  let terms = topicTerms(opts.query);
  if (!terms.length && opts.allWords) terms = [...new Set(tokenize(opts.query))];
  if (!terms.length) return [];
  syncTurnIndex(db);

  const total = (db.prepare(`SELECT COUNT(*) AS n FROM turns_fts`).get() as { n: number }).n;
  if (!total) return [];
  const dfStmt = db.prepare(`SELECT COUNT(*) AS n FROM turns_fts WHERE turns_fts MATCH ?`);
  // Short numbers are usually leftovers of a date, so they only count when some chat contains them ("Model 3").
  const numbers = [...new Set(tokenize(opts.query))].filter((t) => /^\d{1,2}$/.test(t) && !terms.includes(t));
  terms = [...terms, ...numbers.filter((t) => (dfStmt.get(quote(t)) as { n: number }).n > 0)];
  const idfs = new Map(
    terms.map((t) => {
      const n = (dfStmt.get(quote(t)) as { n: number }).n;
      return [t, Math.log(1 + (total - n + 0.5) / (n + 0.5))] as const;
    }),
  );

  const related = [...new Set((opts.related ?? []).flatMap((r) => tokenize(r)))].filter((t) => !terms.includes(t)).slice(0, 24);
  const match = [...new Set([...terms.flatMap((t) => [t, ...synonymsOf(t)]), ...related])].map(quote).join(" OR ");
  const where: string[] = [];
  const args: (string | number)[] = [match];
  if (opts.start) (where.push("t.local_date >= ?"), args.push(opts.start));
  if (opts.end) (where.push("t.local_date <= ?"), args.push(opts.end));
  if (opts.excludeConversationId) (where.push("t.conversation_id != ?"), args.push(opts.excludeConversationId));
  if (opts.excludeTurnIds?.length) {
    where.push(`t.id NOT IN (${opts.excludeTurnIds.map(() => "?").join(",")})`);
    args.push(...opts.excludeTurnIds);
  }
  const rows = db
    .prepare(
      `SELECT t.id, t.created_at, um.content AS question, f.question AS q, f.answer AS a, f.topic AS topic, cm.project_id,
              bm25(turns_fts, 3.0, 1.0, 2.0) AS rank
       FROM turns_fts f
       JOIN turn_index i ON i.rid = f.rowid
       JOIN turns t ON t.id = i.turn_id
       JOIN messages um ON um.id = t.user_message_id
       LEFT JOIN conversation_meta cm ON cm.conversation_id = t.conversation_id
       WHERE turns_fts MATCH ? ${where.map((w) => `AND ${w}`).join(" ")}
       ORDER BY rank LIMIT ${CANDIDATES}`,
    )
    .all(...args) as { id: string; created_at: string; question: string; q: string; a: string; topic: string; project_id: string | null; rank: number }[];

  const now = (opts.now ?? new Date()).getTime();
  const best = Math.max(1e-9, ...rows.map((r) => -r.rank));
  const min = opts.minConfidence ?? MIN_CONFIDENCE;
  const words = (s: string) => new Set(s.split(" "));
  const seenQuestions = new Set<string>();
  const scored = rows
    .filter((r) => !opts.statementsOnly || !isQuestion(r.question))
    .map((r) => {
      const primary = words(`${r.q} ${r.topic}`);
      const secondary = words(r.a);
      let confidence = coverage(terms, (t) => idfs.get(t)!, primary, secondary);
      if (related.length) {
        // Two independent related words are about as telling as one word of the query itself; never enough for certainty.
        const n = related.filter((t) => primary.has(t)).length + related.filter((t) => !primary.has(t) && secondary.has(t)).length * 0.5;
        confidence = Math.max(confidence, Math.min(0.6, confidence + n * 0.2));
      }
      const days = Math.max(0, (now - Date.parse(r.created_at)) / 86_400_000);
      const recency = Math.exp(-days / 45);
      const score = confidence + 0.2 * (-r.rank / best) + 0.08 * recency + (opts.projectId && r.project_id === opts.projectId ? 0.1 : 0);
      return { id: r.id, confidence, score, key: wordingKey(r.question), at: r.created_at };
    })
    .sort((a, b) => b.score - a.score || b.at.localeCompare(a.at));
  let kept = scored.filter((r) => r.confidence >= min);
  let possible = false;
  if (!kept.length && opts.allowPossible) {
    const [first, ...rest] = [...scored].sort((a, b) => b.confidence - a.confidence);
    const runnerUp = rest.find((r) => r.key !== first!.key)?.confidence ?? 0;
    const standsOut = (min: number, lead: number) => !!first && first.confidence >= min && first.confidence >= runnerUp * lead;
    if (first && (standsOut(POSSIBLE_CONFIDENCE, POSSIBLE_LEAD) || standsOut(LONE_CONFIDENCE, LONE_LEAD))) {
      kept = [first];
      possible = true;
    }
  }
  return kept
    // The same question asked twice is one memory: keep the best-ranked (all else equal, the newest).
    .filter((r) => !seenQuestions.has(r.key) && !!seenQuestions.add(r.key))
    .slice(0, opts.limit ?? 5)
    .map(({ id, confidence, score }) => ({ id, confidence, score, ...(possible ? { possible: true as const } : {}) }));
}
