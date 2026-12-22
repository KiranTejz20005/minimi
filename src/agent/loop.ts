import type { MessageParam } from "@anthropic-ai/sdk/resources/messages/messages.mjs";
import type { DatabaseSync } from "node:sqlite";
import type { SearchProvider } from "../search/types.js";
import { getConfig } from "../config.js";
import { defaultMainModel, extractToolCalls } from "../llm/anthropic.js";
import type { LLM } from "../llm/types.js";
import type { AssistantBlock, LLMEvent, SystemBlock, TokenUsage } from "../llm/types.js";
import { MemoryStore } from "../memory/store.js";
import { TurnCitationRegistry } from "../search/tool.js";
import {
  AGENT_TOOLS,
  executeToolCall,
  getTool,
  listTools,
  isTransientError,
  labelForCall,
  stableStringify,
  stepToolBudget,
  type ToolContext,
  type ToolExecResult,
} from "../tools/registry.js";
import type { ToolErrorKind } from "../tools/types.js";
import { looksLikeToolMarkup, parseTextToolCalls, stripToolMarkup } from "./text-tool-calls.js";
import { PermissionGate, type ApprovalAction, type ApprovalMode } from "./permissions.js";

export interface LoopCallbacks {
  onStatus?: (text: string) => void;
  onSearchStart?: (queries: string[], ids?: string[]) => void;
  onSearchDone?: (payload: {
    query: string;
    count: number;
    ms: number;
    cached: boolean;
    callId?: string;
    results?: { title: string; url: string }[];
    error?: string;
    /** Answered from an identical call earlier in this turn (nothing was re-run). */
    duplicate?: true;
  }) => void;
  /**
   * Text already sent through onToken was the lead-in to a tool call ("Let me check..."), not the answer: drop what has been
   * shown so far. The answer follows as fresh onToken calls.
   */
  onAnswerReset?: () => void;
  onToolStart?: (tools: { id: string; tool: string; label: string }[]) => void;
  onToolDone?: (payload: {
    id: string;
    tool: string;
    label: string;
    ms: number;
    error?: string;
    /** Answered from an identical call earlier in this turn (nothing was re-run). */
    duplicate?: true;
  }) => void;
  /**
   * One request per step for every gated call of that step; the answer is all-or-nothing for the batch.
   * Each action is `{ tool, label, verb }` (verb = the tool's actionLabel, e.g. "Fetch page").
   */
  requestApproval?: (actions: ApprovalAction[]) => Promise<boolean>;
  onSearchBatch?: (payload: {
    step: number;
    queryCount: number;
    batchDurationMs: number;
    queries: { query: string; durationMs: number }[];
  }) => void;
  onToken?: (text: string) => void;
  /** Once per finished tool call (run, duplicate or declined; budget-dropped calls never run), for per-tool traces. */
  onToolTrace?: (payload: ToolTracePayload) => void;
  /** A model step stopped at the output limit (stopReason "max_tokens") and the loop recovered or gave up. */
  onTruncation?: (payload: TruncationEvent) => void;
}

export type ToolTracePayload = {
  step: number;
  id: string;
  name: string;
  label: string;
  ms: number;
  error?: string;
  errorKind?: ToolErrorKind;
  duplicate?: true;
  declined?: true;
};

/**
 * kind "answer": the answer was cut off -> "continue" (asked once for the rest) or "gave_up" (still cut off: a note was
 * appended). kind "tool_call": a tool call was cut off mid-arguments -> "retry" (step asked again) or "gave_up" (dropped).
 */
export type TruncationEvent = { step: number; kind: "answer" | "tool_call"; action: "continue" | "retry" | "gave_up" };

export type StepUsage = { step: number } & TokenUsage;

/** A tool call the loop actually executed this turn (duplicates and budget-dropped calls are not listed). */
export interface ExecutedToolCall {
  id: string;
  name: string;
  label: string;
  input: unknown;
  content: string;
  error?: string;
  ms: number;
}

export interface AgentLoopResult {
  answer: string;
  registry: TurnCitationRegistry;
  steps: number;
  /** Executed (non-duplicate) calls of search tools. */
  searches: number;
  toolCalls: ExecutedToolCall[];
  /** Which budget forced the final answer, if any. */
  budget?: "steps" | "tool_calls" | "time" | "no_progress";
  /** Model requests made, including retries and continuations. */
  llmCalls: number;
  /** Provider-reported token totals for the turn; null when the provider reported none. */
  usage: TokenUsage | null;
  /** The same per step (continuations and retries count toward their step), in step order. */
  stepUsage: StepUsage[];
}

export type LoopLimits = {
  /** Model<->tool rounds; the last step has no tools. Default: MAX_STEPS. */
  maxSteps?: number;
  /** Executed tool calls per turn across all tools. Default: MAX_TOOL_CALLS_PER_TURN. */
  maxToolCalls?: number;
  /** Concurrent tool calls inside one step. Default: MAX_PARALLEL_TOOLS. */
  maxParallel?: number;
  /** Pause before the single retry of a transient LLM failure. Default 300ms. */
  llmRetryDelayMs?: number;
  /** Wall-clock budget for the turn, approval waits excluded. Default: MAX_TURN_MS. */
  maxTurnMs?: number;
  /** Longest silence of a model stream. Default: LLM_IDLE_TIMEOUT_MS. */
  llmIdleMs?: number;
};

function sumUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  const cached = (a?.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0);
  const written = (a?.cacheWriteInputTokens ?? 0) + (b.cacheWriteInputTokens ?? 0);
  return {
    inputTokens: (a?.inputTokens ?? 0) + b.inputTokens,
    outputTokens: (a?.outputTokens ?? 0) + b.outputTokens,
    ...(a?.cachedInputTokens !== undefined || b.cachedInputTokens !== undefined ? { cachedInputTokens: cached } : {}),
    ...(written > 0 ? { cacheWriteInputTokens: written } : {}),
  };
}

function toolResultBlocks(
  calls: { id: string; content: string }[],
): MessageParam {
  return {
    role: "user",
    content: calls.map((c) => ({
      type: "tool_result" as const,
      tool_use_id: c.id,
      content: c.content,
    })),
  };
}

function abortError(): Error {
  const e = new Error("The turn was cancelled");
  e.name = "AbortError";
  return e;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/** Resolve with `p`, or with `onAbort` as soon as the signal fires. `p` never causes an unhandled rejection. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal | undefined, onAbort: T): Promise<T> {
  p.catch(() => {});
  if (!signal) return p;
  if (signal.aborted) return Promise.resolve(onAbort);
  return new Promise<T>((resolve, reject) => {
    const done = () => resolve(onAbort);
    signal.addEventListener("abort", done, { once: true });
    p.then(
      (v) => (signal.removeEventListener("abort", done), resolve(v)),
      (e) => (signal.removeEventListener("abort", done), reject(e)),
    );
  });
}

/**
 * Transient (worth one more try): network failures, timeouts, 408/429/5xx (incl. 529 overloaded), a stream that
 * ended without its final event. Fatal: aborts and every other 4xx (bad request, auth, ...) and unknown shapes.
 */
export function classifyLlmError(err: unknown): "transient" | "fatal" {
  if (!err || typeof err !== "object") return "fatal";
  const e = err as { name?: string; message?: string; status?: unknown; statusCode?: unknown; response?: { status?: unknown }; cause?: unknown };
  if (e.name === "AbortError" || e.name === "APIUserAbortError") return "fatal";
  const raw = e.status ?? e.statusCode ?? e.response?.status ?? (e.cause as { status?: unknown } | undefined)?.status;
  const status = typeof raw === "number" ? raw : undefined;
  if (status !== undefined) return status === 408 || status === 429 || status >= 500 ? "transient" : "fatal";
  const msg = e.message ?? "";
  if (isTransientError(msg) || /stream ended without|overloaded|rate.?limit|connection (error|closed|reset|lost)|terminated|network|socket|ENOTFOUND|EPIPE|premature close/i.test(msg)) return "transient";
  return "fatal";
}

const THINKING_IDLE_FACTOR = 4;

/** Passes a stream through, failing with a (transient) timeout when nothing arrives for `ms`; `cancel` then stops the request. */
async function* withIdleTimeout<T extends { type: string }>(stream: AsyncIterable<T>, idleMs: number, cancel: () => void): AsyncIterable<T> {
  const it = stream[Symbol.asyncIterator]();
  let finished = false;
  let ms = idleMs;
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`LLM stream timed out: no data for ${Math.round(ms / 1000)}s`)), ms);
      });
      const next = it.next();
      next.catch(() => {}); // abandoned on timeout; its later rejection is not an error of ours
      const r = await Promise.race([next, idle]).finally(() => clearTimeout(timer));
      if (r.done) {
        finished = true;
        return;
      }
      // Models think without sending anything; silence then is not a dropped connection.
      ms = r.value.type === "thinking_started" ? idleMs * THINKING_IDLE_FACTOR : idleMs;
      yield r.value;
    }
  } finally {
    if (!finished) {
      cancel();
      void it.return?.(undefined)?.catch?.(() => {});
    }
  }
}

/** Text held back at the start of a step: a short lead-in to a tool call should not flash up as if it were the answer. */
const LEAD_IN_CHARS = 80;

async function consumeStream(
  stream: AsyncIterable<LLMEvent>,
  callbacks: LoopCallbacks,
  emitAsAnswer: boolean,
  /** Hold back a tool-less answer (the caller may replace it with a forced search). */
  hold = false,
  /** Set once any token reached the client, so a failed step is not retried (it would duplicate text). */
  progress: { emitted: boolean } = { emitted: false },
  /** Characters to hold back before streaming live (0 = stream from the first token). */
  leadIn = 0,
): Promise<StepOutput> {
  let buffered = "";
  let thinking = "";
  const toolNames = listTools().map((t) => t.name);
  // Live streaming holds back anything from a "<" onward until we know it is not a tool call written as text.
  let pending = "";
  let markupSeen = false;
  let held = "";
  let holding = leadIn > 0;
  const send = (t: string) => {
    if (!t) return;
    progress.emitted = true;
    callbacks.onToken?.(t);
  };
  const emit = (t: string) => {
    if (!holding) return send(t);
    held += t;
    if (held.length >= leadIn) release();
  };
  const release = () => {
    holding = false;
    send(held);
    held = "";
  };
  const feed = (delta: string) => {
    pending += delta;
    for (;;) {
      if (markupSeen) {
        pending = "";
        return;
      }
      const lt = pending.indexOf("<");
      if (lt < 0) {
        emit(pending);
        pending = "";
        return;
      }
      if (lt > 0) {
        emit(pending.slice(0, lt));
        pending = pending.slice(lt);
      }
      const gt = pending.indexOf(">");
      if (gt < 0) {
        if (pending.length > 200) {
          emit(pending); // a long "<" with no tag end is just text
          pending = "";
        }
        return;
      }
      const tag = pending.slice(0, gt + 1);
      if (looksLikeToolMarkup(tag, toolNames)) {
        markupSeen = true;
        pending = "";
        return;
      }
      emit(tag);
      pending = pending.slice(gt + 1);
    }
  };

  for await (const ev of stream) {
    if (ev.type === "text_delta") {
      buffered += ev.text;
      if (emitAsAnswer) feed(ev.text);
    } else if (ev.type === "thinking_delta") {
      thinking += ev.text;
      const line = ev.text.trim();
      if (line) callbacks.onStatus?.(line);
    } else if (ev.type === "done") {
      const toolCalls = extractToolCalls(ev.content);
      const textFromBlocks = blockText(ev.content);
      const combined = textFromBlocks || buffered;

      if (toolCalls.length > 0) {
        const statusText = (combined + thinking).trim();
        if (statusText) callbacks.onStatus?.(statusText);
      } else if (emitAsAnswer) {
        if (!markupSeen) emit(pending); // flush a held "<..." tail that turned out to be plain text
        if (holding && !markupSeen) release();
      } else if (buffered && !hold && !looksLikeToolMarkup(buffered, toolNames)) {
        emit(buffered);
      }

      return { content: ev.content, text: combined, emitted: progress.emitted, stopReason: ev.stopReason, usage: ev.usage };
    }
  }

  throw new Error("LLM stream ended without done event");
}

type StepOutput = {
  content: AssistantBlock;
  text: string;
  emitted: boolean;
  stopReason: string | null;
  usage?: TokenUsage;
};

/** The reply is incomplete: output limit reached or connection dropped. */
const isCut = (stopReason: string | null) => stopReason === "max_tokens" || stopReason === "interrupted";

const REFUSAL_TEXT = "The model declined to answer this request. Try rephrasing it, or choose another model.";
/** Asked for in the prompt because current Claude models reject a forced tool choice; if the model still does not search, the loop does. */
const FORCE_SEARCH_NOTE =
  "(This question depends on current information. Call web_search before answering, together with any other tools you need.)";

const hasThinking = (content: AssistantBlock) => Array.isArray(content) && content.some((b) => b.type === "thinking" || b.type === "redacted_thinking");

// ---- output-limit recovery --------------------------------------------------------------------------
const CONTINUE_PROMPT = "Continue exactly where you stopped.";
const CUT_OFF_NOTE = "(The answer was cut off at the length limit.)";
const TOOL_CUT_NOTE =
  "(Your previous reply was cut off at the length limit in the middle of a tool call, so nothing was run. Call the tool again with complete, shorter arguments and keep any text before it brief.)";
const OVERLAP_MIN = 6;
const OVERLAP_MAX = 200;

/**
 * Length of the longest start of `next` (OVERLAP_MIN..OVERLAP_MAX chars) that `prev` already ends with: text a
 * continuation repeated from the cut-off tail. Shorter coincidences ("the") are not treated as repeats.
 */
export function overlapLength(prev: string, next: string): number {
  for (let n = Math.min(OVERLAP_MAX, prev.length, next.length); n >= OVERLAP_MIN; n--) {
    if (prev.endsWith(next.slice(0, n))) return n;
  }
  return 0;
}

/** Could more text turn `buf` into a longer repeat of `prev`'s tail? */
function overlapStillPossible(prev: string, buf: string): boolean {
  for (let n = Math.max(buf.length + 1, OVERLAP_MIN); n <= Math.min(OVERLAP_MAX, prev.length); n++) {
    if (prev.slice(prev.length - n).startsWith(buf)) return true;
  }
  return false;
}

/**
 * Streams a continuation of `prev` without repeating its tail: tokens are held only while they could still be a
 * repeat (usually just the first one), then flow straight through. `text()` is exactly what was emitted.
 */
function overlapTrimmer(prev: string, emit: (t: string) => void) {
  let buf = "";
  let out = "";
  let decided = false;
  const send = (t: string) => {
    if (!t) return;
    out += t;
    emit(t);
  };
  const decide = () => {
    decided = true;
    send(buf.slice(overlapLength(prev, buf)));
    buf = "";
  };
  return {
    feed(t: string) {
      if (decided) return send(t);
      buf += t;
      if (buf.length >= OVERLAP_MAX || !overlapStillPossible(prev, buf)) decide();
    },
    flush() {
      if (!decided) decide();
    },
    text: () => out,
  };
}

/** A copy of `messages` with `note` appended to the last user message (after any tool_result blocks, keeping pairing). */
function withNote(messages: MessageParam[], note: string): MessageParam[] {
  const last = messages.at(-1);
  if (!last || last.role !== "user") return [...messages, { role: "user", content: note }];
  const content =
    typeof last.content === "string" ? `${last.content}\n\n${note}` : [...last.content, { type: "text" as const, text: note }];
  return [...messages.slice(0, -1), { ...last, content }];
}

function blockText(content: AssistantBlock): string {
  if (typeof content === "string") return content;
  let out = "";
  for (const b of content) {
    if (b.type === "text") out += b.text;
  }
  return out;
}

type Call = { id: string; name: string; input: unknown };

/** Same normalisation the dispatcher uses to memoise: calls with equal keys are the same call. null = never deduplicated. */
function dedupeKeyOf(c: Call): string | null {
  const def = getTool(c.name);
  if (!def || def.effect === "write") return null;
  try {
    const v = def.validate(c.input);
    return `${c.name}:${def.dedupeKey ? def.dedupeKey(v) : stableStringify(v)}`;
  } catch {
    return null; // invalid input: let the dispatcher produce its error
  }
}

function errorResult(c: Call, error: string, ms = 0): ToolExecResult {
  const label = labelForCall(c.name, c.input);
  const esc = error.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return { id: c.id, name: c.name, label, ms, error, content: `<tool_error name="${c.name}" error="${esc}"/>` };
}

/** Run `fn` over `items` with at most `limit` in flight. `fn` must not throw. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
}

export async function runAgentLoop(opts: {
  llm: LLM;
  system: SystemBlock[];
  messages: MessageParam[];
  signal?: AbortSignal;
  callbacks?: LoopCallbacks;
  searchProvider?: SearchProvider;
  model?: string;
  db?: DatabaseSync;
  store?: MemoryStore;
  /** If set, step 1 must search: the model is asked to, and if it does not, this query is searched for it. */
  forceSearch?: string | (() => Promise<string>);
  /** Settings > Preferences > Web search off: the model is not offered web_search. */
  disableWebSearch?: boolean;
  /** Other tools the user's settings switch off. Neither offered to the model nor executed if it asks anyway. */
  disabledTools?: string[];
  /** Turns memory tools must not return (the one being answered, the one being regenerated). */
  excludeTurnIds?: readonly string[];
  /** The user's IANA time zone. */
  tz?: string;
  /** Composer approval mode (default "auto"). Without a requestApproval callback nothing can be asked, so it is moot. */
  approvalMode?: ApprovalMode;
  /** Attribute tool writes (save_memory) to this turn / conversation. */
  turnId?: string;
  conversationId?: string;
  /** Overrides for the config budgets (tests, evals). */
  limits?: LoopLimits;
}): Promise<AgentLoopResult> {
  const cfg = getConfig();
  const maxSteps = Math.max(1, opts.limits?.maxSteps ?? cfg.MAX_STEPS);
  const maxToolCalls = Math.max(1, opts.limits?.maxToolCalls ?? cfg.MAX_TOOL_CALLS_PER_TURN);
  const maxParallel = Math.max(1, opts.limits?.maxParallel ?? cfg.MAX_PARALLEL_TOOLS);
  const retryDelayMs = opts.limits?.llmRetryDelayMs ?? 300;
  const signal = opts.signal;
  const callbacks = opts.callbacks ?? {};
  const registry = new TurnCitationRegistry();
  const messages = opts.forceSearch ? withNote(opts.messages, FORCE_SEARCH_NOTE) : [...opts.messages];
  const maxTurnMs = opts.limits?.maxTurnMs ?? cfg.MAX_TURN_MS;
  const idleMs = opts.limits?.llmIdleMs ?? cfg.LLM_IDLE_TIMEOUT_MS;
  const startedAt = Date.now();
  let approvalWaitMs = 0;
  let llmCalls = 0;
  let stalledSteps = 0;
  const disabled = new Set([...(opts.disabledTools ?? []), ...(opts.disableWebSearch ? ["web_search"] : [])]);
  const offeredTools = disabled.size ? AGENT_TOOLS.filter((t) => !disabled.has(t.name)) : AGENT_TOOLS;
  let answer = "";
  let steps = 0;
  let toolCallsUsed = 0;
  let budget: AgentLoopResult["budget"];
  const executed: ExecutedToolCall[] = [];

  const toolCtx: ToolContext = {
    db: opts.db as DatabaseSync,
    store: opts.store,
    searchProvider: opts.searchProvider,
    registry,
    signal,
    turnId: opts.turnId,
    conversationId: opts.conversationId,
    excludeTurnIds: opts.excludeTurnIds,
    tz: opts.tz,
    disabledTools: disabled,
    counts: {},
  };
  // Policy comes from each tool's definition (permissions.ts). A caller that names a mode but cannot ask gets refusals for
  // gated calls, never silent approval; only a caller that names none and cannot ask (scripts, evals) runs ungated.
  const gate = new PermissionGate(!!callbacks.requestApproval, opts.approvalMode ?? (callbacks.requestApproval ? "auto" : "full"), toolCtx);
  const isSearchTool = (name: string) => !!getTool(name)?.isSearch;
  const throwIfAborted = () => {
    if (signal?.aborted) throw abortError();
  };

  const model = opts.model ?? defaultMainModel();
  const toolNames = () => listTools().map((t) => t.name);

  // Provider-reported token usage, summed per step (a step's retry or continuation counts toward that step).
  const usageByStep = new Map<number, TokenUsage>();
  const addUsage = (step: number, u: TokenUsage | undefined) => {
    if (!u) return;
    usageByStep.set(step, sumUsage(usageByStep.get(step), u));
  };

  /** One model step. A transient failure is retried once, but only while nothing has reached the client. */
  const streamStep = async (
    req: Parameters<LLM["stream"]>[0],
    emitAsAnswer: boolean,
    hold: boolean,
    cbs: LoopCallbacks = callbacks,
    leadIn = 0,
  ): Promise<StepOutput> => {
    for (let attempt = 0; ; attempt++) {
      const progress = { emitted: false };
      llmCalls += 1;
      try {
        const idle = new AbortController();
        const stream = opts.llm.stream({ ...req, signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal });
        return await consumeStream(withIdleTimeout(stream, idleMs, () => idle.abort()), cbs, emitAsAnswer, hold, progress, leadIn);
      } catch (err) {
        throwIfAborted();
        if (attempt >= 1 || progress.emitted || classifyLlmError(err) !== "transient") throw err;
        callbacks.onStatus?.("Model connection hiccup, retrying…");
        await sleep(retryDelayMs, signal);
        throwIfAborted();
      }
    }
  };

  /**
   * `partial` (already streamed) stopped at the output limit: ask once for the rest, without tools, and stream it onto
   * the same answer. Still cut off (or the request fails): keep what we have and append a visible note.
   */
  const continueAnswer = async (partial: string, history: MessageParam[], step: number, reason: string | null): Promise<string> => {
    callbacks.onStatus?.(reason === "interrupted" ? "The connection dropped mid-answer - continuing it" : "The answer reached the length limit - continuing it");
    callbacks.onTruncation?.({ step, kind: "answer", action: "continue" });
    const trimmer = overlapTrimmer(partial, (t) => callbacks.onToken?.(t));
    let stillCut = true;
    try {
      const r = await streamStep(
        {
          system: opts.system,
          messages: [...history, { role: "assistant", content: partial }, { role: "user", content: CONTINUE_PROMPT }],
          withheldTools: offeredTools,
          model,
          signal,
        },
        true,
        false,
        { ...callbacks, onToken: trimmer.feed },
      );
      addUsage(step, r.usage);
      stillCut = isCut(r.stopReason);
    } catch {
      throwIfAborted();
    }
    trimmer.flush();
    throwIfAborted();
    const full = partial + trimmer.text();
    if (!stillCut) return full;
    const note = `${full.trim() ? "\n\n" : ""}${CUT_OFF_NOTE}`;
    callbacks.onToken?.(note);
    callbacks.onTruncation?.({ step, kind: "answer", action: "gave_up" });
    return full + note;
  };

  for (let step = 1; step <= maxSteps; step++) {
    steps = step;
    const toolCapHit = toolCallsUsed >= maxToolCalls;
    const timeUp = step > 1 && Date.now() - startedAt - approvalWaitMs >= maxTurnMs;
    const noProgress = stalledSteps >= 2;
    const withholdTools = step === maxSteps || toolCapHit || timeUp || noProgress;
    if (withholdTools && step > 1) {
      budget = toolCapHit ? "tool_calls" : timeUp ? "time" : noProgress ? "no_progress" : "steps";
      callbacks.onStatus?.(
        {
          tool_calls: "Tool call limit reached for this turn - answering with what I have",
          time: "Time limit reached for this turn - answering with what I have",
          no_progress: "Repeated calls bring nothing new - answering with what I have",
          steps: "Step limit reached - answering with what I have",
        }[budget],
      );
    }
    const mustSearch = step === 1 && !!opts.forceSearch && !withholdTools;
    const req = {
      system: opts.system,
      messages,
      tools: withholdTools ? undefined : offeredTools,
      ...(withholdTools ? { withheldTools: offeredTools } : {}),
      forceTool: mustSearch,
      forceToolName: mustSearch ? "web_search" : undefined,
      model,
      signal,
    };

    // Every step streams live, except one whose tool-less answer would be thrown away for a forced search.
    const emitLive = !mustSearch;
    const first = await streamStep(req, emitLive, mustSearch, callbacks, withholdTools ? 0 : LEAD_IN_CHARS);
    throwIfAborted();
    addUsage(step, first.usage);
    let { content, text, stopReason } = first;
    let emittedLive = first.emitted;
    let calls = extractToolCalls(content);

    // A tool call cut off mid-arguments (output limit) is never run: the step is asked once more, then the call is dropped.
    const cutToolCall = () =>
      isCut(stopReason) && !withholdTools && (calls.length > 0 || looksLikeToolMarkup(text, toolNames()));
    if (cutToolCall()) {
      callbacks.onStatus?.("A tool call was cut off at the length limit - retrying the step");
      callbacks.onTruncation?.({ step, kind: "tool_call", action: "retry" });
      // The cut-off reply is not kept in the history (no tool_use without its result); the note goes to this retry only.
      // What already streamed was the lead-in to a call that never ran: withdraw it, the retry streams from scratch.
      if (emittedLive) callbacks.onAnswerReset?.();
      emittedLive = false;
      const noted = withNote(messages, TOOL_CUT_NOTE);
      const again = await streamStep({ ...req, messages: noted }, emitLive, mustSearch, callbacks, LEAD_IN_CHARS);
      throwIfAborted();
      addUsage(step, again.usage);
      ({ content, text, stopReason } = again);
      // Thinking blocks are only valid in the conversation that produced them, so then the note has to stay.
      if (hasThinking(content)) messages.splice(0, messages.length, ...noted);
      emittedLive = again.emitted;
      calls = extractToolCalls(content);
      if (cutToolCall()) {
        callbacks.onStatus?.("The tool call was cut off again - answering without it");
        callbacks.onTruncation?.({ step, kind: "tool_call", action: "gave_up" });
        if (emittedLive) callbacks.onAnswerReset?.();
        emittedLive = false;
        content = [];
        calls = [];
        text = "";
        stopReason = null;
      }
    }

    if (stopReason === "refusal") {
      if (emittedLive) callbacks.onAnswerReset?.();
      answer = REFUSAL_TEXT;
      callbacks.onToken?.(answer);
      break;
    }

    // "Must search" means a search, not just any tool call: other tools the model chose run alongside it.
    const wantsSearch = mustSearch && !calls.some((c) => c.name === "web_search");
    if (wantsSearch && calls.length > 0) {
      const query = typeof opts.forceSearch === "function" ? await opts.forceSearch() : opts.forceSearch!;
      const use = { type: "tool_use" as const, id: `forced_${Date.now().toString(36)}`, name: "web_search", input: { query } as unknown };
      // Before the model's own calls, so the per-step limit can never cut the search off.
      const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : [...content];
      const at = blocks.findIndex((b) => b.type === "tool_use");
      blocks.splice(at < 0 ? blocks.length : at, 0, use as never);
      content = blocks as typeof content;
      calls = extractToolCalls(content);
    } else if (wantsSearch) {
      const query =
        typeof opts.forceSearch === "function" ? await opts.forceSearch() : opts.forceSearch!;
      content = [
        {
          type: "tool_use",
          id: `forced_${Date.now().toString(36)}`,
          name: "web_search",
          input: { query },
        },
      ];
      calls = extractToolCalls(content);
      text = "";
    }

    if (!calls.length && !withholdTools && looksLikeToolMarkup(text, listTools().map((t) => t.name))) {
      // The model wrote a tool call as text instead of calling the function: turn it back into a real call.
      const leaked = parseTextToolCalls(text, listTools().map((t) => t.schema));
      if (leaked.calls.length > 0) {
        const uses = leaked.calls.slice(0, 4).map((c, i) => ({
          type: "tool_use" as const,
          id: "textcall_" + step + "_" + i + "_" + Date.now().toString(36),
          name: c.name,
          input: c.input as unknown,
        }));
        content = [...(leaked.rest ? [{ type: "text" as const, text: leaked.rest }] : []), ...uses];
        calls = extractToolCalls(content);
        text = leaked.rest;
        if (text.trim()) callbacks.onStatus?.(text.trim());
      }
    }

    if (!calls.length || withholdTools) {
      // Final answer. (A model that calls tools anyway when none were offered is ignored: no tool_use is kept
      // in the history without its result.)
      // Never show tool-call markup as an answer (a model that tries to call a tool when none can run).
      const markupAnswer = looksLikeToolMarkup(text, toolNames());
      answer = markupAnswer ? stripToolMarkup(text, listTools().map((t) => t.schema)) : text;
      if (markupAnswer && !emittedLive && answer.trim()) callbacks.onToken?.(answer);
      if (isCut(stopReason) && !markupAnswer && answer.trim()) {
        answer = await continueAnswer(answer, messages, step, stopReason);
      } else if (calls.length === 0 && text.trim()) {
        messages.push({ role: "assistant", content: content as never });
      }
      break;
    }
    messages.push({ role: "assistant", content: content as never });
    if (emittedLive) callbacks.onAnswerReset?.(); // what was streamed was the lead-in to these calls

    // ---- plan the step: duplicates ride along free, the rest is subject to the step and turn budgets ----
    const firstByKey = new Map<string, Call>();
    const dupsOf = new Map<string, Call[]>();
    const unique: Call[] = [];
    const dupParent = new Map<string, string>();
    for (const c of calls) {
      const key = dedupeKeyOf(c);
      const first = key ? firstByKey.get(key) : undefined;
      if (first) {
        dupsOf.set(first.id, [...(dupsOf.get(first.id) ?? []), c]);
        dupParent.set(c.id, first.id);
      } else {
        if (key) firstByKey.set(key, c);
        unique.push(c);
      }
    }
    const perStep = stepToolBudget();
    const turnLeft = Math.max(0, maxToolCalls - toolCallsUsed);
    const allowed = Math.min(perStep, turnLeft);
    const toRun = unique.slice(0, allowed);
    const droppedReason = turnLeft <= perStep ? "tool call limit reached for this turn" : "tool limit reached for this step";
    const droppedIds = new Set(unique.slice(allowed).map((c) => c.id));

    // ---- approvals: ONE request for every gated call of this step; decisions are stored per call ----
    const pending = gate.callsNeedingPrompt(toRun);
    if (pending.length > 0 && callbacks.requestApproval) {
      let ok = false;
      const askedAt = Date.now();
      try {
        ok = await raceAbort(callbacks.requestApproval(pending.map((c) => gate.actionFor(c))), signal, false);
      } catch {
        ok = false;
      }
      approvalWaitMs += Date.now() - askedAt;
      throwIfAborted();
      gate.record(ok, pending);
    }

    const runnable = (c: Call) => !droppedIds.has(c.id) && !(dupParent.has(c.id) && droppedIds.has(dupParent.get(c.id)!));
    const started = calls.filter(runnable);
    const searchStarted = started.filter((c) => isSearchTool(c.name));
    const otherStarted = started.filter((c) => !isSearchTool(c.name));
    if (searchStarted.length > 0) {
      callbacks.onSearchStart?.(
        searchStarted.map((c) => labelForCall(c.name, c.input)),
        searchStarted.map((c) => c.id),
      );
    }
    if (otherStarted.length > 0) {
      callbacks.onToolStart?.(otherStarted.map((c) => ({ id: c.id, tool: c.name, label: labelForCall(c.name, c.input) })));
    }

    // ---- execute ----
    const results = new Map<string, ToolExecResult>();
    const emitDone = (c: Call, res: ToolExecResult) => {
      if (isSearchTool(c.name)) {
        callbacks.onSearchDone?.({
          query: res.search?.query ?? res.label,
          count: res.search?.count ?? 0,
          ms: res.ms,
          cached: res.search?.cached ?? false,
          callId: c.id,
          results: res.search?.results ?? [],
          error: res.error,
          ...(res.duplicate ? { duplicate: true as const } : {}),
        });
      } else {
        callbacks.onToolDone?.({
          id: c.id,
          tool: c.name,
          label: res.label,
          ms: res.ms,
          error: res.error,
          ...(res.duplicate ? { duplicate: true as const } : {}),
        });
      }
    };
    const execOne = async (c: Call): Promise<void> => {
      let res: ToolExecResult;
      if (signal?.aborted) {
        res = errorResult(c, "cancelled");
      } else {
        try {
          res = await executeToolCall(c, toolCtx, gate.allows(c.name, c.input, c.id));
        } catch (e) {
          // The dispatcher never throws; this keeps one tool's failure from ever taking its siblings down.
          res = errorResult(c, e instanceof Error ? e.message : "tool failed");
        }
      }
      results.set(c.id, res);
      emitDone(c, res);
      traceCall(c, res);
      for (const d of dupsOf.get(c.id) ?? []) {
        const dres: ToolExecResult = { ...res, id: d.id, ms: 0, duplicate: true };
        results.set(d.id, dres);
        emitDone(d, dres);
        traceCall(d, dres);
      }
    };
    const traceCall = (c: Call, res: ToolExecResult) =>
      callbacks.onToolTrace?.({
        step,
        id: c.id,
        name: c.name,
        label: res.label,
        ms: res.ms,
        ...(res.error ? { error: res.error } : {}),
        ...(res.errorKind ? { errorKind: res.errorKind } : {}),
        ...(res.duplicate ? { duplicate: true as const } : {}),
        ...(res.declined ? { declined: true as const } : {}),
      });

    const batchT0 = Date.now();
    const writes = toRun.filter((c) => getTool(c.name)?.effect === "write");
    const reads = toRun.filter((c) => getTool(c.name)?.effect !== "write");
    await pool(reads, maxParallel, execOne);
    for (const w of writes) await execOne(w); // model order, one at a time, after the reads
    const batchDurationMs = Date.now() - batchT0;
    throwIfAborted();

    const searchRuns = toRun.filter((c) => isSearchTool(c.name)).map((c) => results.get(c.id)!);
    if (searchRuns.length > 0) {
      callbacks.onSearchBatch?.({
        step,
        queryCount: searchRuns.length,
        batchDurationMs,
        queries: searchRuns.map((r) => ({ query: r.label, durationMs: r.ms })),
      });
    }

    for (const c of toRun) {
      const r = results.get(c.id)!;
      if (r.declined || r.duplicate) continue;
      toolCallsUsed += 1;
      executed.push({ id: c.id, name: c.name, label: r.label, input: c.input, content: r.content, error: r.error, ms: r.ms });
    }

    const toolMessage = calls.map((c) => {
      const r = results.get(c.id);
      return r
        ? { id: c.id, content: r.content }
        : { id: c.id, content: `<tool_error name="${c.name}" error="${droppedReason}"/>` };
    });
    messages.push(toolResultBlocks(toolMessage));
    // A step whose every call repeated an earlier one, or was refused before running, taught the model nothing.
    const learned = toRun.some((c) => {
      const r = results.get(c.id)!;
      return !r.duplicate && r.errorKind !== "limit" && r.errorKind !== "disabled" && r.errorKind !== "unknown_tool";
    });
    stalledSteps = learned ? 0 : stalledSteps + 1;
  }

  if (!answer.trim() && !signal?.aborted) {
    const history: MessageParam[] = [
      ...messages,
      {
        role: "user",
        content: "Answer the user's question now in plain text, using any tool results above. Do not call tools.",
      },
    ];
    const retry = await streamStep({ system: opts.system, messages: history, withheldTools: offeredTools, model, signal }, true, false).catch(() => null);
    throwIfAborted();
    addUsage(steps, retry?.usage);
    const text = retry?.text ?? "";
    if (text.trim() && isCut(retry?.stopReason ?? null)) {
      answer = await continueAnswer(text, history, steps, retry?.stopReason ?? null);
    } else {
      answer = text.trim() ? text : "I couldn't generate an answer this time. Please try again or rephrase the question.";
      if (!text.trim()) callbacks.onToken?.(answer);
    }
  }

  const searches = Object.entries(toolCtx.counts).reduce((n, [name, c]) => n + (isSearchTool(name) ? c : 0), 0);
  const stepUsage = [...usageByStep].sort(([a], [b]) => a - b).map(([step, u]) => ({ step, ...u }));
  const usage = stepUsage.length
    ? stepUsage.reduce<TokenUsage>((t, { step: _step, ...u }) => sumUsage(t, u), { inputTokens: 0, outputTokens: 0 })
    : null;
  return { llmCalls, answer, registry, steps, searches, toolCalls: executed, budget, usage, stepUsage };
}
