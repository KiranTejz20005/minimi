import type { Tool } from "@anthropic-ai/sdk/resources/messages/messages.mjs";
import type { DatabaseSync } from "node:sqlite";
import type { ZodError } from "zod";
import type { MemoryStore } from "../memory/store.js";
import type { SearchProvider } from "../search/types.js";
import type { TurnCitationRegistry } from "../search/tool.js";

/**
 * The tool contract. A tool is ONE ToolDefinition registered in src/tools/registry.ts;
 * the loop, the permission gate and the dispatcher read everything they need from it.
 * Adding a tool = write a definition + add it to BUILTIN_TOOLS. No other file changes.
 */

/** Per-call context. `counts` is the per-turn use counter, keyed by tool name (the dispatcher maintains it). */
export type ToolContext = {
  db: DatabaseSync;
  store?: MemoryStore;
  searchProvider?: SearchProvider;
  registry: TurnCitationRegistry;
  /** Turn-level cancellation. The dispatcher layers the tool's own timeout on top of this. */
  signal?: AbortSignal;
  /** Set once the turn row exists; tools that write (save_memory) attribute changes to it. */
  turnId?: string;
  conversationId?: string;
  /** The user's IANA time zone, for "today". */
  tz?: string;
  /** Turns that are not memories: the one being answered and, when regenerating, the one it replaces. */
  excludeTurnIds?: readonly string[];
  /** Tools the user switched off. Enforced by the dispatcher, whatever the model asks for. */
  disabledTools?: ReadonlySet<string>;
  /** Identical calls that failed this turn (dispatcher-owned): dedupe key -> count and last error. */
  failures?: Map<string, { n: number; error: string }>;
  counts: Record<string, number>;
  /** Duplicate-call memo for this turn (dispatcher-owned): dedupe key -> first result. */
  seen?: Map<string, ToolExecResult>;
};

/** Groups for the Settings page. */
export type ToolCategory = "web" | "memory" | "files" | "reference" | "developer" | "world" | "money" | "utility" | "tasks";

/** A page a result is based on. The dispatcher numbers it for citing and fills in the `[@i]` marks of the content. */
export type ToolSource = { url: string; title: string; publishedAt?: string | null };

export type ToolErrorKind = "unknown_tool" | "disabled" | "declined" | "invalid_input" | "limit" | "timeout" | "cancelled" | "transient" | "failed";

export type ToolSearchMeta = {
  query: string;
  count: number;
  cached: boolean;
  results?: { title: string; url: string }[];
  error?: string;
};

/** What a tool's run() returns. The dispatcher turns it into a ToolExecResult. */
export type ToolResult = {
  /** Text handed back to the model as the tool_result (XML-ish; untrusted data is escaped and labelled). */
  content: string;
  /** Short human label for the UI / approval prompt (defaults to the definition's label()). */
  label?: string;
  /** Set when the call failed in a way the model should know about. */
  error?: string;
  /** Optional hook payload: the web_search card in the UI reads this. */
  search?: ToolSearchMeta;
  /** Citable pages. Write `[@0]`, `[@1]`... in `content` where the citation number of sources[0], sources[1]... belongs. */
  sources?: ToolSource[];
};

/** Thrown by validate(); the dispatcher turns it into a tool error the model can read and fix. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

/** What exactly is wrong with the arguments, so the model can fix the call: "query: Required; limit: ...". No values are echoed. */
export function describeIssues(error: ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
    .join("; ");
}

/** Only tools with effect "read" are ever retried automatically. */
export type RetryPolicy = { retries: number; backoffMs: number };

export type ToolDefinition<Input = any> = {
  /** Must equal schema.name. */
  name: string;
  /** What the model sees. */
  schema: Tool;
  /** Parse + validate the model's raw arguments. Throw ToolInputError (or a ZodError) when invalid. */
  validate: (raw: unknown) => Input;
  run: (input: Input, ctx: ToolContext) => Promise<ToolResult>;

  category?: ToolCategory;
  /** Short name for people, e.g. "Air quality". */
  title?: string;
  /** One line for the system prompt: when to pick this tool. The prompt's list of specialist tools is built from these. */
  hint?: string;
  /** One line for the Settings page when there is no hint (tools with their own rules in the prompt). */
  about?: string;

  /** UI label for a call, computed from raw (possibly invalid) input. */
  label?: (raw: unknown) => string;
  /** Exact, human-readable description of THIS call for the approval prompt (may read the DB). Falls back to label(). */
  describe?: (input: Input, ctx: ToolContext) => string;
  /** Verb phrase for the approval prompt, e.g. "Fetch page". */
  actionLabel?: string;

  /** Search-style tool: the loop emits search_start/search_done SSE events and the search trace batch for it. */
  isSearch?: boolean;
  /** "read" (default) tools may be retried and deduplicated freely; "write" tools never are. */
  effect?: "read" | "write";
  /**
   * Approval class used by PermissionGate:
   *  - "network":   asked about in "request" mode (reaches the internet)
   *  - "sensitive": always asked unless mode is "full" (changes persistent user data)
   */
  approval?: "network" | "sensitive";
  /** Extra check for "auto" mode: true when this specific call is unusual enough to confirm (e.g. a private-looking URL). */
  needsApproval?: (input: Input, ctx: ToolContext) => boolean;

  /** Resources the tool needs; the dispatcher returns an explicit error instead of crashing when missing. */
  needs?: ("db" | "store")[];
  /** Max calls per turn (successful or not). A function so it can read live config. */
  maxPerTurn?: number | (() => number);
  /** Hard wall-clock limit for one call (ms). Composed with ctx.signal via AbortSignal.any. */
  timeoutMs?: number;
  retry?: RetryPolicy;
  /**
   * Keep successful results this long and reuse them in later turns. Only for tools whose result depends on nothing but
   * the input: never for anything that reads the user's data.
   */
  cacheTtlMs?: number;
  /** Normalised key for duplicate-call prevention. Default: tool name + stable JSON of the validated input. */
  dedupeKey?: (input: Input) => string;

  /** Text for a declined call. */
  declined?: (label: string) => string;
  /** Text for a failed call (validation, limit, timeout, crash). */
  errorContent?: (label: string, error: string) => string;
};

export type ToolExecResult = {
  id: string;
  name: string;
  label: string;
  content: string;
  ms: number;
  search?: ToolSearchMeta;
  error?: string;
  /** Why it failed, for the trace and for callers that must not parse messages. */
  errorKind?: ToolErrorKind;
  declined?: boolean;
  /** True when this call was answered from an earlier identical call in the same turn. */
  duplicate?: boolean;
};
