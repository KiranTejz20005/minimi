import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlockParam,
  MessageParam,
  RawContentBlockStartEvent,
  RawMessageStreamEvent,
} from "@anthropic-ai/sdk/resources/messages/messages.mjs";
import { getConfig } from "../config.js";
import type {
  AssistantBlock,
  LLM,
  LLMEvent,
  LLMJsonRequest,
  LLMStreamRequest,
  NormalizedToolCall,
  TokenUsage,
} from "./types.js";

type PartialTool = { id: string; name: string; json: string };

function extractToolCalls(content: AssistantBlock): NormalizedToolCall[] {
  if (!Array.isArray(content)) return [];
  const out: NormalizedToolCall[] = [];
  for (const block of content) {
    if (block.type === "tool_use") {
      out.push({ id: block.id, name: block.name, input: block.input });
    }
  }
  return out;
}

export { extractToolCalls };

/** Message usage -> TokenUsage. Input counts cached prompt tokens too (read + written), like OpenAI's prompt_tokens. */
function usageOf(u: unknown): TokenUsage | undefined {
  if (!u || typeof u !== "object") return undefined;
  const r = u as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  if (typeof r.input_tokens !== "number" && typeof r.output_tokens !== "number") return undefined;
  return {
    inputTokens: n(r.input_tokens) + n(r.cache_read_input_tokens) + n(r.cache_creation_input_tokens),
    outputTokens: n(r.output_tokens),
    ...(typeof r.cache_read_input_tokens === "number" ? { cachedInputTokens: r.cache_read_input_tokens } : {}),
    ...(n(r.cache_creation_input_tokens) > 0 ? { cacheWriteInputTokens: n(r.cache_creation_input_tokens) } : {}),
  };
}

/**
 * Request settings that depend on the model. Sending one a model does not know is a 400, so anything not known to be
 * accepted is left out and the model runs on its defaults.
 */
export function modelOptions(model: string, effort: "low" | "medium"): Record<string, unknown> {
  // Effort does not exist before the 4.6 generation (and on Haiku 4.5).
  const hasEffort = !/^claude-(3|haiku-4|(?:sonnet|opus)-4-[0-5]|(?:sonnet|opus)-4-20)/.test(model);
  return {
    // Only Sonnet 5.5 can skip thinking before the first token; every other current model rejects this value.
    ...(/^claude-sonnet-5-5$/.test(model) ? { thinking: { type: "between_tools" } } : {}),
    ...(hasEffort ? { output_config: { effort } } : {}),
  };
}

/** Cache the conversation so far: each step of a tool loop then only pays full price for what is new. Never mutates the input. */
export function withCacheBreakpoint(messages: MessageParam[]): MessageParam[] {
  const last = messages.at(-1);
  if (!last) return messages;
  const blocks = (typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : [...last.content]) as ContentBlockParam[];
  const i = blocks.length - 1;
  const block = blocks[i];
  if (!block || (block.type !== "text" && block.type !== "tool_result") || (block.type === "text" && !block.text)) return messages;
  blocks[i] = { ...block, cache_control: { type: "ephemeral" } };
  return [...messages.slice(0, -1), { ...last, content: blocks }];
}

export function createAnthropicLlm(apiKey?: string): LLM {
  const cfg = getConfig();
  const key = apiKey ?? cfg.ANTHROPIC_API_KEY;
  if (!key) {
    throw new Error("ANTHROPIC_API_KEY not set");
  }
  const client = new Anthropic({ apiKey: key });

  return {
    async *stream(req: LLMStreamRequest): AsyncIterable<LLMEvent> {
      const stream = client.messages.stream(
        {
          model: req.model,
          max_tokens: req.maxTokens ?? Math.max(8_192, cfg.MAX_OUTPUT_TOKENS),
          system: req.system,
          messages: withCacheBreakpoint(req.messages as MessageParam[]),
          // req.forceTool is not sent: current Claude models answer a forced tool_choice with a 400 (see LLMStreamRequest).
          tools: req.tools ?? req.withheldTools,
          ...(!req.tools && req.withheldTools?.length ? { tool_choice: { type: "none" } } : {}),
          ...modelOptions(req.model, "medium"),
        } as unknown as Parameters<typeof client.messages.stream>[0],
        { signal: req.signal },
      );

      const tools = new Map<number, PartialTool>();
      let currentToolIndex: number | null = null;

      for await (const event of stream as AsyncIterable<RawMessageStreamEvent>) {
        if (event.type === "content_block_start") {
          const start = event as RawContentBlockStartEvent;
          if (start.content_block.type === "thinking") yield { type: "thinking_started" };
          if (start.content_block.type === "tool_use") {
            currentToolIndex = start.index;
            tools.set(start.index, {
              id: start.content_block.id,
              name: start.content_block.name,
              json: "",
            });
          }
        } else if (event.type === "content_block_delta") {
          const d = event.delta;
          if (d.type === "text_delta" && d.text) {
            yield { type: "text_delta", text: d.text };
          } else if (d.type === "thinking_delta" && d.thinking) {
            yield { type: "thinking_delta", text: d.thinking };
          } else if (d.type === "input_json_delta" && currentToolIndex !== null) {
            const t = tools.get(currentToolIndex);
            if (t) t.json += d.partial_json;
          }
        } else if (event.type === "content_block_stop") {
          currentToolIndex = null;
        } else if (event.type === "message_stop") {
          break;
        }
      }

      const final = await stream.finalMessage();
      const content = final.content as unknown as AssistantBlock;
      const usage = usageOf(final.usage);

      yield {
        type: "done",
        stopReason: final.stop_reason,
        content,
        ...(usage ? { usage } : {}),
      };
    },

    async json<T>(req: LLMJsonRequest): Promise<T> {
      const res = await client.messages.create({
        model: req.model,
        max_tokens: 4096, // thinking, where the model has it, counts toward this
        system: req.system,
        messages: [{ role: "user", content: req.user }],
        ...modelOptions(req.model, "low"),
      } as unknown as Anthropic.MessageCreateParamsNonStreaming, { signal: req.signal });
      if (res.stop_reason === "refusal") throw new Error("the model declined this request");
      const text =
        res.content.find((c) => c.type === "text")?.text?.trim() ?? "";
      const cleaned = text
        .replace(/^```json\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
      return JSON.parse(cleaned) as T;
    },
  };
}

/** Anthropic if its key is set, otherwise the OpenAI-compatible (NVIDIA) provider. */
export async function createLlm(): Promise<LLM> {
  const cfg = getConfig();
  if (cfg.ANTHROPIC_API_KEY?.trim()) return createAnthropicLlm();
  const { createOpenAILlm } = await import("./openai.js");
  return createOpenAILlm();
}

export function defaultMainModel(): string {
  return getConfig().MODEL_MAIN;
}
