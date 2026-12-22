import type { TokenUsage } from "./types.js";

/** USD per million tokens (Anthropic list prices, checked 2026-12). Unknown models have no price: their cost is reported as null, never guessed. */
const PRICES: [RegExp, { input: number; output: number; cachedInput?: number }][] = [
  [/^claude-opus-5-[56]$/, { input: 4, output: 20, cachedInput: 0.2 }],
  [/^claude-sonnet-5-[56]$/, { input: 2, output: 10, cachedInput: 0.1 }],
  [/^claude-sonnet-5$/, { input: 2, output: 10 }],
  [/^claude-haiku-5-5$/, { input: 0.1, output: 0.5 }], // prompts up to 100K tokens; the history budget keeps us far below
];

/** 5-minute cache writes (the only kind this app makes) cost 1.25x the input price. */
const CACHE_WRITE_RATE = 1.25;

/** Estimated USD cost of a turn, or null when the model's price is not known. Cached input without a known rate is billed as normal input. */
export function estimateCostUsd(model: string, usage: TokenUsage | null): number | null {
  if (!usage) return null;
  const p = PRICES.find(([re]) => re.test(model))?.[1];
  if (!p) return null;
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const written = Math.min(usage.cacheWriteInputTokens ?? 0, usage.inputTokens - cached);
  const usd = ((usage.inputTokens - cached - written) * p.input + written * p.input * CACHE_WRITE_RATE + cached * (p.cachedInput ?? p.input) + usage.outputTokens * p.output) / 1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}
