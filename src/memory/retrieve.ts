import type { DatabaseSync } from "node:sqlite";
import type { Clock } from "../clock.js";
import { MemoryStore, type TurnWithContent } from "./store.js";
import type { TimeRef } from "./temporal.js";
import { formatDisplayDate, stripDateExpressions } from "./temporal.js";
import { formatMemoryBlock } from "./format.js";
import { topicTerms } from "./relevance.js";
import { MIN_CONFIDENCE, searchTurns } from "./turn-index.js";

/** Limits on what may be recalled. The turn being answered must always be excluded. */
export type RecallScope = {
  excludeTurnIds?: readonly string[];
  excludeConversationId?: string;
  projectId?: string | null;
  /** Minimum share of the topic a turn must cover (0..1). */
  minConfidence?: number;
  /** Offer a clear front-runner below the threshold, marked as uncertain. */
  allowPossible?: boolean;
  /** Words related to the topic (see TurnSearchOptions.related). */
  related?: readonly string[];
  now?: Date;
};

export type RecalledTurn = TurnWithContent & { score?: number; confidence?: number; possible?: true };

export type RetrieverResult =
  | {
      status: "hit";
      resolvedLabel: string;
      date_adjusted?: boolean;
      date_mismatch?: boolean;
      turns: RecalledTurn[];
      otherQuestions: { id: string; time: string; question: string }[];
    }
  | {
      status: "miss";
      resolvedLabel: string;
      checkedDates: string[];
      nearest: RecalledTurn | null;
    }
  | { status: "none" };

/**
 * Look up earlier turns by date and/or topic. WHETHER to look is decided by src/agent/intent.ts, not here.
 * "hit" = turns that match, "miss" = nothing does, "none" = the request names neither a date nor a topic.
 */
export function retrieve(db: DatabaseSync, message: string, timeRefs: TimeRef[], tz: string, scope?: RecallScope): AgentRecall;
export function retrieve(message: string, timeRefs: TimeRef[], tz: string, clock: Clock, store: MemoryStore): RetrieverResult;
export function retrieve(
  a: DatabaseSync | string,
  b: string | TimeRef[],
  c: TimeRef[] | string,
  d: string | Clock,
  e?: RecallScope | MemoryStore,
): RetrieverResult | AgentRecall {
  if (typeof a !== "string") {
    return toAgentRecall(retrieveCore(b as string, c as TimeRef[], d as string, new MemoryStore(a), (e as RecallScope | undefined) ?? {}));
  }
  return retrieveCore(a, b as TimeRef[], c as string, e as MemoryStore, { now: (d as Clock).now() });
}

/** Agent-facing recall shape (legacy `kind` field). */
export type RecallResult = AgentRecall;

export type AgentRecall =
  | {
      kind: "hit";
      turns: {
        id: string;
        localDate: string;
        question: string;
        answer: string | null;
        score?: number;
        confidence?: number;
        possible?: true;
      }[];
      otherQuestions: { id: string; time: string; question: string }[];
      dateAdjusted?: boolean;
      dateMismatch?: boolean;
      resolvedLabel: string;
    }
  | { kind: "none" }
  | { kind: "miss"; resolvedDates: string[]; nearest?: { id: string; localDate: string; question: string } };

const LISTS_THE_DAY = /\bwhat did (i|we) (ask|talk|discuss|chat|cover)\b(?!.*\b(about|regarding)\s+(?!(yesterday|today|last|on)\b)\w)/i;

function retrieveCore(message: string, timeRefs: TimeRef[], tz: string, store: MemoryStore, scope: RecallScope): RetrieverResult {
  const topic = stripDateExpressions(message);
  const hasTopic = topicTerms(topic).length > 0 && !(timeRefs.length > 0 && LISTS_THE_DAY.test(message));
  const excluded = new Set(scope.excludeTurnIds ?? []);

  const byTopic = (start?: string, end?: string, minConfidence = scope.minConfidence ?? MIN_CONFIDENCE): RecalledTurn[] => {
    const hits = searchTurns(store.db, {
      query: topic,
      start,
      end,
      excludeTurnIds: scope.excludeTurnIds,
      excludeConversationId: scope.excludeConversationId,
      projectId: scope.projectId,
      minConfidence,
      allowPossible: scope.allowPossible,
      related: scope.related,
      limit: 8,
      now: scope.now,
    });
    // A clearly weaker match next to a strong one is noise, not a second memory.
    const best = hits[0]?.score ?? 0;
    const rows = store.turnsByIds(hits.map((h) => h.id));
    return hits
      .filter((h) => h.score >= best * 0.7)
      .flatMap((h) => (rows.has(h.id) ? [{ ...rows.get(h.id)!, score: h.score, confidence: h.confidence, ...(h.possible ? { possible: true as const } : {}) }] : []));
  };
  const onDates = (start: string, end: string): RecalledTurn[] =>
    store
      .turnsInDateRange(start, end)
      .filter((t) => !excluded.has(t.id) && t.conversation_id !== scope.excludeConversationId);

  if (!timeRefs.length) {
    if (!hasTopic) return { status: "none" };
    const rows = byTopic();
    if (rows.length) return packHit(rows, true, "topic recall", false, false);
    return { status: "miss", resolvedLabel: "topic recall", checkedDates: [], nearest: null };
  }

  const resolvedLabel = timeRefs.map((r) => `'${r.text}' → ${formatDisplayDate(r.candidates[0]!.start, tz)}`).join("; ");
  const checked = new Set<string>();
  // Inside a date window the date already narrows the search, so a partial topic match is enough.
  const inWindow = (start: string, end: string): RecalledTurn[] => {
    checked.add(start).add(end);
    return hasTopic ? byTopic(start, end, Math.min(0.3, scope.minConfidence ?? 1)) : onDates(start, end);
  };

  for (const ref of timeRefs) {
    for (const win of ref.candidates) {
      const rows = inWindow(win.start, win.end);
      if (rows.length) return packHit(rows, hasTopic, resolvedLabel, false, false);
    }
  }
  const first = timeRefs[0]!.candidates[0]!;
  // People are often a day off.
  const near = inWindow(shiftDate(first.start, -1), shiftDate(first.end, 1));
  if (near.length && hasTopic) return packHit(near, true, resolvedLabel, true, false);
  // Right topic, wrong date: say so rather than denying the conversation happened.
  const elsewhere = hasTopic ? byTopic(undefined, undefined, Math.max(0.6, scope.minConfidence ?? 0)) : [];
  if (elsewhere.length) return packHit(elsewhere, true, resolvedLabel, false, true);
  return {
    status: "miss",
    resolvedLabel,
    checkedDates: [...checked].slice(0, 6),
    nearest: store.nearestTurn(first.start, { excludeTurnIds: scope.excludeTurnIds }),
  };
}

function packHit(
  rows: RecalledTurn[],
  topic: boolean,
  resolvedLabel: string,
  date_adjusted: boolean,
  date_mismatch: boolean,
): RetrieverResult {
  const ordered = topic
    ? rows
    : rows.sort(
        (a, b) =>
          a.local_date.localeCompare(b.local_date) ||
          a.local_time.localeCompare(b.local_time),
      );
  const primaryCap = topic ? 3 : 12;
  const full = ordered.slice(0, primaryCap);
  const daySet = new Set(full.map((t) => t.local_date));
  const others = topic
    ? ordered
        .slice(3)
        .filter((t) => daySet.has(t.local_date))
        .map((t) => ({
          id: t.id,
          time: t.local_time,
          question: truncate(t.user_question, 160),
        }))
    : ordered.slice(primaryCap).map((t) => ({
        id: t.id,
        time: t.local_time,
        question: truncate(t.user_question, 160),
      }));

  return {
    status: "hit",
    resolvedLabel,
    date_adjusted: date_adjusted || undefined,
    date_mismatch: date_mismatch || undefined,
    turns: full,
    otherQuestions: others,
  };
}

function shiftDate(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + delta));
  return dt.toISOString().slice(0, 10);
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

export function recalledTurnIds(result: RetrieverResult | AgentRecall): string[] {
  if ("kind" in result) {
    return result.kind === "hit" ? result.turns.map((t) => t.id) : [];
  }
  if (result.status !== "hit") return [];
  return result.turns.map((t) => t.id);
}

function toAgentRecall(result: RetrieverResult): AgentRecall {
  if (result.status === "hit") {
    return {
      kind: "hit",
      turns: result.turns.map((t) => ({
        id: t.id,
        localDate: t.local_date,
        question: t.user_question,
        answer: t.assistant_answer,
        ...(t.score !== undefined ? { score: t.score, confidence: t.confidence } : {}),
        ...(t.possible ? { possible: true as const } : {}),
      })),
      otherQuestions: result.otherQuestions,
      dateAdjusted: result.date_adjusted,
      dateMismatch: result.date_mismatch,
      resolvedLabel: result.resolvedLabel,
    };
  }
  if (result.status === "none") return { kind: "none" };
  return {
    kind: "miss",
    resolvedDates: result.checkedDates,
    nearest: result.nearest
      ? {
          id: result.nearest.id,
          localDate: result.nearest.local_date,
          question: result.nearest.user_question.slice(0, 120),
        }
      : undefined,
  };
}

export function renderMemoryBlock(
  recall: RetrieverResult | AgentRecall,
  tz: string,
  db?: DatabaseSync,
): string | null {
  if ("kind" in recall) {
    if (recall.kind === "none") return null;
    if (db) {
      const core = agentRecallToRetriever(recall, tz);
      return formatMemoryBlock(core, new MemoryStore(db), tz);
    }
    if (recall.kind === "miss") {
      const dates = recall.resolvedDates.join(", ") || "that date";
      let xml = `<memory status="miss" resolved="${dates}">\nNo stored conversation for ${dates}.\n`;
      if (recall.nearest) {
        xml += `<nearest id="${recall.nearest.id}" date="${recall.nearest.localDate}">${recall.nearest.question}</nearest>\n`;
      }
      return `${xml}</memory>`;
    }
    let xml = `<memory status="hit" resolved="${recall.resolvedLabel}">\n`;
    for (const t of recall.turns) {
      xml += `  <turn id="${t.id}" date="${formatDisplayDate(t.localDate, tz)}">\n`;
      xml += `    <user>${t.question}</user>\n`;
      if (t.answer) xml += `    <assistant>${t.answer.slice(0, 4800)}</assistant>\n`;
      xml += `  </turn>\n`;
    }
    xml += `</memory>`;
    return xml;
  }
  if (!db) return null;
  return formatMemoryBlock(recall, new MemoryStore(db), tz);
}

function agentRecallToRetriever(recall: AgentRecall, tz: string): RetrieverResult {
  if (recall.kind === "none") return { status: "none" };
  if (recall.kind === "miss") {
    return {
      status: "miss",
      resolvedLabel: recall.resolvedDates.join(", "),
      checkedDates: recall.resolvedDates,
      nearest: null,
    };
  }
  return {
    status: "hit",
    resolvedLabel: recall.resolvedLabel,
    date_adjusted: recall.dateAdjusted,
    date_mismatch: recall.dateMismatch,
    turns: recall.turns.map((t) => ({
      id: t.id,
      user_id: "local",
      conversation_id: "",
      user_message_id: "",
      assistant_message_id: null,
      created_at: "",
      tz,
      local_date: t.localDate,
      local_time: "",
      topic: null,
      entities: null,
      digest_status: "pending",
      status: "ok",
      is_demo: 0,
      user_question: t.question,
      assistant_answer: t.answer,
      conversation_title: null,
      ...(t.possible ? { possible: true as const } : {}),
    })),
    otherQuestions: recall.otherQuestions,
  };
}
