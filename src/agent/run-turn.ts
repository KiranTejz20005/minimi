import type { DatabaseSync } from "node:sqlite";
import type { Clock } from "../clock.js";
import { getClock } from "../clock.js";
import { getConfig } from "../config.js";
import { getDb } from "../db.js";
import { createLlm } from "../llm/anthropic.js";
import type { LLM } from "../llm/types.js";
import { DigestQueue } from "../memory/digest.js";
import type { ApprovalMode } from "./permissions.js";
import {
  type RecallResult,
  type RecallScope,
  recalledTurnIds,
  renderMemoryBlock,
  retrieve,
} from "../memory/retrieve.js";
import { formatDisplayDate, ends, resolveTimeRefs, stripDateExpressions } from "../memory/temporal.js";
import { topicTerms } from "../memory/relevance.js";
import {
  MemoryStore,
  appendMessage,
  completeTurn,
  createConversation,
  createTurn,
  getConversation,
  getConversationMessages,
  localParts,
  saveSources,
} from "../memory/store.js";
import { createTraceWriter } from "../trace.js";
import { newId } from "../util/ids.js";
import { buildContext, droppedHistory } from "./context.js";
import { relatedWords } from "../memory/expand.js";
import { renderSummaryBlock, updateSummary } from "../memory/summary.js";
import { renderSavedMemoryBlock } from "../memory/saved.js";
import { runMemorySearch } from "../tools/memory-search.js";
import { revokeTurnAttachments } from "../files/doc.js";
import { renderRecentToolResults, saveToolResults } from "./tool-history.js";
import { composeUserContext, isValidTimeZone, readPrefs } from "../preferences.js";
import { userFacingError } from "../llm/user-error.js";
import { redactSecrets } from "../util/redact.js";
import {
  citedNumbers,
  collectSources,
  sourcesToPayload,
  stripInvalidCitations,
} from "./citations.js";
import type { SearchProvider } from "../search/types.js";
import { needsFreshData, planRequest, searchQueryFrom } from "./intent.js";
import { runAgentLoop, type LoopCallbacks, type TruncationEvent } from "./loop.js";
import type { TokenUsage } from "../llm/types.js";
import { estimateCostUsd } from "../llm/pricing.js";

// Request understanding lives in intent.ts; re-exported for existing importers.
export { isCalculation, isDateTimeQuestion, isGreeting, isMemoryRequest, isSaveOrForget, needsFreshData, referencesAttachment, searchQueryFrom } from "./intent.js";

let digestQueue: DigestQueue | null = null;

export function getDigestQueue(db: DatabaseSync): DigestQueue {
  if (!digestQueue) digestQueue = new DigestQueue(new MemoryStore(db));
  return digestQueue;
}

export type MemoryEventPayload = {
  status: "hit" | "miss" | "none";
  text?: string;
  turns?: { id: string; localDate: string; question: string }[];
  miss?: { dates: string[] };
};

export type TurnEventHandlers = LoopCallbacks & {
  /** Fired as soon as the conversation exists (before any model work), so clients can lock onto its id. */
  onConversation?: (id: string) => void;
  /** Fired once the turn's row exists, so a caller can refer to it even when the turn later fails. */
  onTurn?: (turnId: string) => void;
  onMemory?: (payload: MemoryEventPayload) => void;
  onSources?: (sources: ReturnType<typeof sourcesToPayload>) => void;
  onDone?: (payload: {
    turnId: string;
    conversationId: string;
    answer: string;
    searchCount?: number;
  }) => void;
  onError?: (message: string) => void;
};

export interface RunTurnInput {
  message: string;
  tz: string;
  conversationId?: string;
  signal?: AbortSignal;
  /** Override DB/clock for eval; defaults to process singletons. */
  db?: DatabaseSync;
  clock?: Clock;
  llm?: LLM;
  searchProvider?: SearchProvider;
  /** Model id override for this turn (defaults to MODEL_MAIN). */
  model?: string;
  /** What the LLM sees as the user message (e.g. with attachments); `message` is what gets stored/shown. */
  contextMessage?: string;
  /** Files uploaded with this message; bound to the conversation as soon as it exists. */
  attachmentIds?: string[];
  /** Composer approval mode for this turn (see permissions.ts). */
  approvalMode?: ApprovalMode;
  /** Pre-rendered <saved_memories> block (facts the user asked to keep); injected into the new user message. */
  savedMemoryXml?: string;
  /** Turn being regenerated: the same question, about to be replaced, so it must not be recalled as a memory. */
  replacesTurnId?: string;
  /** Force a first web search on time-sensitive questions. Default: on for real providers, off for an injected `llm`. */
  enforceFreshSearch?: boolean;
}

export interface RunTurnResult {
  turnId: string;
  conversationId: string;
  answer: string;
  recalledIds: string[];
  searchCount: number;
  /** Web sources registered for citations this turn (may be fewer than searchCount if a search failed). */
  sourceCount: number;
  steps: number;
  firstStatusMs: number | null;
  firstTokenMs: number | null;
  totalMs: number;
  /** Provider-reported token totals for the turn (all model calls); null when the provider reported none. */
  usage: TokenUsage | null;
}

/** Readable line for a truncation trace row (the Runs view shows `label` under the humanised stage name). */
function truncationLabel(t: TruncationEvent): string {
  if (t.kind === "answer") {
    return t.action === "continue"
      ? `Answer reached the output limit at step ${t.step}; asked the model to continue`
      : "Answer still cut off after one continuation; marked as cut off";
  }
  return t.action === "retry"
    ? `A tool call was cut off at step ${t.step}; it was not run and the step was retried`
    : "The tool call was cut off again; answered without it";
}

function memoryStatusText(recall: RecallResult, tz: string): string | undefined {
  if (recall.kind === "miss") {
    const d = recall.resolvedDates[0];
    return d
      ? `No saved conversation for ${formatDisplayDate(d, tz)}`
      : "No saved conversation about that";
  }
  if (recall.kind === "hit") {
    const display = formatDisplayDate(recall.turns[0]!.localDate, tz);
    if (recall.dateAdjusted) {
      return `Nothing on that day — found it on ${display}`;
    }
    if (recall.turns[0]!.possible) return `Possibly related: a conversation from ${display}`;
    return `Found your conversation from ${display}`;
  }
  return undefined;
}

function memoryPayload(recall: RecallResult | null, tz: string) {
  if (!recall || recall.kind === "none") return { status: "none" as const };
  const text = memoryStatusText(recall, tz);
  if (recall.kind === "miss") {
    return {
      status: "miss" as const,
      text,
      miss: { dates: recall.resolvedDates },
    };
  }
  return {
    status: "hit" as const,
    text,
    turns: recall.turns.map((t) => ({
      id: t.id,
      localDate: t.localDate,
      question: t.question.slice(0, 160),
    })),
  };
}

const round2 = (n: number | undefined): number | undefined => (n === undefined ? undefined : Math.round(n * 100) / 100);

function projectOf(db: DatabaseSync, conversationId: string): string | null {
  const row = db.prepare(`SELECT project_id FROM conversation_meta WHERE conversation_id = ?`).get(conversationId) as { project_id: string | null } | undefined;
  return row?.project_id ?? null;
}

/** Saved memories are context, never a reason to fail a turn. */
function safeSavedMemory(db: DatabaseSync, query: string): string | undefined {
  try {
    return renderSavedMemoryBlock(db, { query }) ?? undefined;
  } catch {
    return undefined;
  }
}

const STOPPED_TEXT = "Stopped before an answer was written.";

/**
 * Stored messages the model must not see as conversation: error notices and "stopped" placeholders shown in an assistant
 * bubble (it did not say them), and the question/answer being regenerated (it would copy its old answer).
 */
function messagesNotForModel(db: DatabaseSync, conversationId: string, replacesTurnId?: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT t.id, t.status, t.user_message_id AS u, t.assistant_message_id AS a, m.content
       FROM turns t LEFT JOIN messages m ON m.id = t.assistant_message_id
       WHERE t.conversation_id = ? AND (t.status != 'ok' OR t.id = ?)`,
    )
    .all(conversationId, replacesTurnId ?? "") as { id: string; status: string; u: string; a: string | null; content: string | null }[];
  const out = new Set<string>();
  for (const r of rows) {
    if (r.id === replacesTurnId) out.add(r.u);
    const placeholder = r.status === "aborted" && (r.content === STOPPED_TEXT || r.content === "The turn was cancelled");
    if (r.a && (r.id === replacesTurnId || r.status === "error" || placeholder)) out.add(r.a);
  }
  return out;
}

export async function runTurn(
  input: RunTurnInput,
  handlers: TurnEventHandlers = {},
): Promise<RunTurnResult> {
  const cfg = getConfig();
  const db = input.db ?? getDb();
  const clock = input.clock ?? getClock();
  // From the client: a zone luxon can't read would turn every date of this turn into null.
  const tz = input.tz && isValidTimeZone(input.tz) ? input.tz : cfg.DEFAULT_TZ;
  const turnStart = clock.now().getTime();
  let firstStatusMs: number | null = null;
  let firstTokenMs: number | null = null;
  const parts = localParts(clock.now(), tz);

  let llm = input.llm;
  if (!llm) {
    if (!cfg.hasLlm || !cfg.hasSearch) {
      const msg = !cfg.hasLlm
        ? "No LLM API key configured — add NVIDIA_API_KEY or ANTHROPIC_API_KEY to .env and restart (see README → API keys)"
        : "Missing TAVILY_API_KEY — copy .env.example to .env";
      handlers.onError?.(msg);
      throw new Error(msg);
    }
    llm = await createLlm();
  }

  let conversationId = input.conversationId;
  if (conversationId) {
    const conv = getConversation(db, conversationId);
    if (!conv) conversationId = undefined;
  }
  if (!conversationId) {
    conversationId = createConversation(db, clock, input.message.slice(0, 80)).id;
  }
  handlers.onConversation?.(conversationId);
  // First-turn uploads are readable by any chat until bound: bind them to THIS conversation right away (not after
  // the turn, which never happens if the turn fails) and drop the temporary read grant.
  if (input.attachmentIds?.length) {
    const bind = db.prepare(`UPDATE attachments SET conversation_id = ? WHERE id = ? AND conversation_id IS NULL`);
    for (const id of input.attachmentIds) bind.run(conversationId, id);
    revokeTurnAttachments(input.attachmentIds);
  }

  const userMsg = appendMessage(
    db,
    conversationId,
    "user",
    input.message,
    parts.createdAt,
  );
  const turn = createTurn(db, {
    conversationId,
    userMessageId: userMsg.id,
    clock,
    tz,
  });

  handlers.onTurn?.(turn.id);

  const trace = createTraceWriter(db, turn.id, clock, turnStart);

  const tTemporal0 = clock.now().getTime();
  const timeRefs = resolveTimeRefs(input.message, clock, tz);
  trace.record("temporal", clock.now().getTime() - tTemporal0, {
    refs: timeRefs.length,
  });

  const prefs = readPrefs(db);
  const hidden = messagesNotForModel(db, conversationId, input.replacesTurnId);
  const history = getConversationMessages(db, conversationId).filter((m) => m.id !== userMsg.id && !hidden.has(m.id));
  const plan = planRequest(input.message, { hasAttachments: !!input.contextMessage, hasHistory: history.length > 0 });
  trace.record("intent", 0, {
    intent: plan.intent,
    recall: plan.recall.mode,
    reason: plan.recall.reason,
    confidence: plan.recall.confidence,
    freshSearch: plan.freshSearch,
    complexity: plan.complexity,
    ...(plan.parts.length ? { parts: plan.parts.length } : {}),
  });

  // Neither the turn being answered nor the one it replaces is a memory.
  const excludeTurnIds = [turn.id, ...(input.replacesTurnId ? [input.replacesTurnId] : [])];
  const recallMode = prefs.memoryRecall ? plan.recall.mode : "none";
  const tRecall0 = clock.now().getTime();
  let recall: RecallResult | null = null;
  let memoryXml: string | undefined;
  let recallError: string | undefined;
  let personalIds: string[] = [];
  let related: string[] = [];
  try {
    if (recallMode === "history" || recallMode === "maybe") {
      const scope: RecallScope = {
        excludeTurnIds,
        projectId: projectOf(db, conversationId),
        now: clock.now(),
        // Ambiguous wording: only a clear match is worth showing, and finding nothing is not worth mentioning.
        ...(recallMode === "maybe" ? { minConfidence: 0.6 } : { allowPossible: true }),
      };
      recall = retrieve(db, input.message, timeRefs, tz, scope);
      if (recall.kind === "miss" && recallMode === "history" && topicTerms(stripDateExpressions(input.message)).length > 0) {
        related = await relatedWords(llm, input.message, input.signal);
        if (related.length) recall = retrieve(db, input.message, timeRefs, tz, { ...scope, related });
      }
      if (recallMode === "maybe" && recall.kind !== "hit") recall = null;
      memoryXml = recall ? renderMemoryBlock(recall, tz, db) ?? undefined : undefined;
    } else if (recallMode === "personal") {
      const found = runMemorySearch(new MemoryStore(db), { query: ends(input.message, 480), limit: 4 }, { excludeTurnIds, statementsOnly: true });
      if (found.error) recallError = found.error;
      if (found.count > 0) {
        memoryXml = found.xml;
        personalIds = found.ids ?? [];
      }
    }
  } catch (e) {
    // Recall is context, never a reason to fail a turn; the trace says it broke.
    recall = null;
    memoryXml = undefined;
    recallError = e instanceof Error ? e.message.slice(0, 200) : "recall failed";
  }
  const recalledIds = recall ? recalledTurnIds(recall) : personalIds;
  trace.record("retrieve", clock.now().getTime() - tRecall0, {
    kind: recall?.kind ?? "skipped",
    mode: recallMode,
    ids: recalledIds,
    ...(related.length ? { related } : {}),
    ...(recall?.kind === "hit"
      ? { scores: recall.turns.map((t) => ({ id: t.id, score: round2(t.score), confidence: round2(t.confidence) })) }
      : {}),
    ...(recallError ? { error: recallError } : {}),
  });

  handlers.onMemory?.(memoryPayload(recall, tz));
  const status = recall ? memoryStatusText(recall, tz) : undefined;
  if (status) {
    if (firstStatusMs === null) firstStatusMs = clock.now().getTime() - turnStart;
    handlers.onStatus?.(status);
  }

  // Settings > Memory off: earlier chats are neither recalled for the model nor readable by it, now or via stored results.
  const disabledTools = [...(prefs.memoryRecall ? [] : ["memory_search", "lookup_claims"]), ...prefs.disabledTools.split(",").filter(Boolean)];
  // Compact results of tools run in earlier turns of this chat, so follow-ups can reuse them (not citable).
  let previousToolResultsXml: string | undefined;
  try {
    previousToolResultsXml = renderRecentToolResults(db, conversationId, { excludeTools: disabledTools, excludeTurnId: input.replacesTurnId });
  } catch {
    previousToolResultsXml = undefined; // an unreadable history must never block the turn
  }
  const dropped = droppedHistory(history);
  // An opening greeting does not need the main model. (Inside a chat, "ok" can approve real work.)
  const model = input.model ?? (plan.complexity === "trivial" ? cfg.MODEL_FAST : cfg.MODEL_MAIN);
  const { system, messages } = buildContext({
    clock,
    tz,
    history,
    userMessage: input.contextMessage ?? input.message,
    memoryXml: memoryXml ?? undefined,
    savedMemoryXml: input.savedMemoryXml ?? safeSavedMemory(db, input.message),
    previousToolResultsXml,
    summaryXml: renderSummaryBlock(db, conversationId, dropped),
    disabledTools: [...disabledTools, ...(prefs.webSearch ? [] : ["web_search"])],
    customInstructions: composeUserContext(prefs) || undefined,
  });

  let loopResult: Awaited<ReturnType<typeof runAgentLoop>>;
  let streamed = ""; // what the user has seen of the answer so far
  try {
    const tLoop0 = clock.now().getTime();
    let searchBatch = 0;
    let truncations = 0;
    const metricHandlers: TurnEventHandlers = {
      ...handlers,
      onStatus: (text) => {
        if (firstStatusMs === null) firstStatusMs = clock.now().getTime() - turnStart;
        handlers.onStatus?.(text);
      },
      onToken: (text) => {
        if (firstTokenMs === null) firstTokenMs = clock.now().getTime() - turnStart;
        streamed += text;
        handlers.onToken?.(text);
      },
      onAnswerReset: () => {
        streamed = "";
        handlers.onAnswerReset?.();
      },
      onSearchBatch: (batch) => {
        handlers.onSearchBatch?.(batch);
        searchBatch += 1;
        trace.record("search", batch.batchDurationMs, {
          batch: searchBatch,
          step: batch.step,
          parallel: batch.queryCount > 1,
          count: batch.queryCount,
          queries: batch.queries,
        });
      },
      onToolTrace: (t) => {
        handlers.onToolTrace?.(t);
        // `tool` duplicates `name`: the Runs view titles unknown stages from detail.tool and detail.label.
        trace.record("tool", t.ms, {
          id: t.id,
          name: t.name,
          tool: t.name,
          label: t.label,
          step: t.step,
          ...(t.error ? { error: t.error } : {}),
          ...(t.errorKind ? { errorKind: t.errorKind } : {}),
          ...(t.duplicate ? { duplicate: true } : {}),
          ...(t.declined ? { declined: true } : {}),
        });
      },
      onTruncation: (t) => {
        handlers.onTruncation?.(t);
        truncations += 1;
        trace.record("truncation", 0, { ...t, label: truncationLabel(t) });
      },
    };
    // Pass db/store/approvalMode so loop can run memory_search/lookup_claims and gate permissions.
    // Called from server.ts POST /api/chat. Tools and their approval policy come from src/tools/registry.ts.
    loopResult = await runAgentLoop({
      llm,
      system,
      messages,
      signal: input.signal,
      callbacks: metricHandlers,
      searchProvider: input.searchProvider,
      model,
      db,
      store: new MemoryStore(db),
      turnId: turn.id,
      conversationId,
      tz,
      disableWebSearch: !prefs.webSearch,
      disabledTools,
      excludeTurnIds,
      approvalMode: input.approvalMode,
      forceSearch: prefs.webSearch && cfg.FORCE_SEARCH !== "0" && (input.enforceFreshSearch ?? !input.llm) && needsFreshData(input.message, !!input.contextMessage, recall?.kind === "hit" && recallMode === "history")
        ? async () => {
            const raw = searchQueryFrom(input.message);
            if (history.length === 0) return raw;
            // Follow-up ("and when was it founded?"): rewrite into a standalone query using the chat so far.
            try {
              const recent = history
                .slice(-4)
                .map((m) => `${m.role}: ${m.content.slice(0, 300)}`)
                .join("\n");
              const r = await llm.json<{ query?: string }>({
                model: cfg.MODEL_FAST,
                system: 'You turn a chat follow-up into one standalone web search query. Reply with JSON only like {"query": "..."}. 3-12 words, no pronouns, include the subject from the conversation.',
                user: `Conversation:\n${recent}\n\nLast user message: ${input.message}`,
                signal: input.signal,
              });
              const q = r?.query?.trim();
              return q ? q.slice(0, 200) : raw;
            } catch {
              return raw;
            }
          }
        : undefined,
    });
    trace.record("llm_step", clock.now().getTime() - tLoop0, {
      steps: loopResult.steps,
      searches: loopResult.searches,
      toolCalls: loopResult.toolCalls.length,
      budget: loopResult.budget ?? null,
      model,
      llmCalls: loopResult.llmCalls,
      cachedInputTokens: loopResult.usage?.cachedInputTokens ?? null,
      costUsd: estimateCostUsd(model, loopResult.usage),
      inputTokens: loopResult.usage?.inputTokens ?? null,
      outputTokens: loopResult.usage?.outputTokens ?? null,
      ...(loopResult.stepUsage.length ? { usage: loopResult.stepUsage } : {}),
      ...(truncations ? { truncations } : {}),
    });
    try {
      saveToolResults(db, turn.id, loopResult.toolCalls);
    } catch {
      /* persisting tool results is an optimisation; the answer matters more */
    }
  } catch (err) {
    const aborted = Boolean(input.signal?.aborted);
    // A stopped answer keeps the text the user already read. Its sources were never saved, so its [n] go.
    const partial = aborted ? stripInvalidCitations(streamed, new Set<number>()).trim() : "";
    const msg = aborted ? partial || STOPPED_TEXT : userFacingError(err);
    if (!aborted) {
      trace.record("error", 0, { error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 1000), label: msg });
      handlers.onError?.(msg);
    }
    const errAsst = appendMessage(
      db,
      conversationId,
      "assistant",
      msg,
      localParts(clock.now(), tz).createdAt,
    );
    completeTurn(
      db,
      turn.id,
      errAsst.id,
      aborted ? "aborted" : "error",
    );
    trace.flush();
    throw err;
  }

  const tCit0 = clock.now().getTime();
  const valid = new Set(loopResult.registry.sources.keys());
  const cited = citedNumbers(loopResult.answer);
  const answer = stripInvalidCitations(loopResult.answer, valid);
  const sources = collectSources(loopResult.registry, cited);
  trace.record("citations", clock.now().getTime() - tCit0, { cited: cited.length });

  const asstMsg = appendMessage(
    db,
    conversationId,
    "assistant",
    answer,
    localParts(clock.now(), tz).createdAt,
  );
  const aborted = Boolean(input.signal?.aborted);
  completeTurn(db, turn.id, asstMsg.id, aborted ? "aborted" : "ok");

  saveSources(
    db,
    turn.id,
    sources.map((s) => ({
      n: s.n,
      url: s.url,
      title: s.title,
      publishedAt: s.publishedAt ?? undefined,
      retrievedAt: s.retrievedAt,
      cited: true,
    })),
  );

  handlers.onSources?.(sourcesToPayload(sources));
  handlers.onDone?.({
    turnId: turn.id,
    conversationId,
    answer,
    searchCount: loopResult.searches,
  });
  trace.flush();

  getDigestQueue(db).enqueue(turn.id, turn.local_date);
  // Off the request path; a failure only means the next turn tries again.
  if (dropped.length) void updateSummary(db, llm, conversationId, dropped).catch(() => {});

  return {
    turnId: turn.id,
    conversationId,
    answer,
    recalledIds,
    searchCount: loopResult.searches,
    sourceCount: loopResult.registry.sources.size,
    steps: loopResult.steps,
    firstStatusMs,
    firstTokenMs,
    totalMs: clock.now().getTime() - turnStart,
    usage: loopResult.usage,
  };
}

export function importConversations(
  db: DatabaseSync,
  clock: Clock,
  payload: {
    conversations: {
      title?: string;
      messages: { role: "user" | "assistant"; content: string; at: string }[];
    }[];
  },
  defaultTz: string,
): number {
  let count = 0;
  for (const c of payload.conversations) {
    const conv = createConversation(db, clock, c.title ?? null);
    let pendingUser: string | null = null;
    for (const m of c.messages) {
      const msg = appendMessage(db, conv.id, m.role, m.content, m.at);
      if (m.role === "user") pendingUser = msg.id;
      else if (m.role === "assistant" && pendingUser) {
        const local = localParts(new Date(m.at), defaultTz);
        db.prepare(
          `INSERT INTO turns (id, conversation_id, user_message_id, assistant_message_id, created_at, tz, local_date, local_time, digest_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'skipped')`,
        ).run(
          newId("t"),
          conv.id,
          pendingUser,
          msg.id,
          m.at,
          defaultTz,
          local.localDate,
          local.localTime,
        );
        pendingUser = null;
        count += 1;
      }
    }
  }
  return count;
}
