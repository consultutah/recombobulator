// Approximate list prices, USD per 1M tokens [input, output], used only for the per-run cost log.
// Prices drift: override or extend with "pricing" in recombobulator.config.json. OpenRouter reports exact
// cost per call, which wins over this table. Unknown models log tokens with cost = null.
export type Price = readonly [input: number, output: number];

const TABLE: Array<[RegExp, Price]> = [
  [/^anthropic:claude-opus-4-[15]/, [5, 25]],
  [/^anthropic:claude-opus/, [15, 75]],
  [/^anthropic:claude-sonnet/, [3, 15]],
  [/^anthropic:claude-haiku-4/, [1, 5]],
  [/^anthropic:claude-3-5-haiku/, [0.8, 4]],
  [/^openai:gpt-5-nano/, [0.05, 0.4]],
  [/^openai:gpt-5-mini/, [0.25, 2]],
  [/^openai:gpt-5/, [1.25, 10]],
  [/^openai:gpt-4\.1-nano/, [0.1, 0.4]],
  [/^openai:gpt-4\.1-mini/, [0.4, 1.6]],
  [/^openai:gpt-4\.1/, [2, 8]],
  [/^openai:gpt-4o-mini/, [0.15, 0.6]],
  [/^openai:gpt-4o/, [2.5, 10]],
  [/^openai:text-embedding-3-small/, [0.02, 0]],
  [/^openai:text-embedding-3-large/, [0.13, 0]],
  [/^xai:grok-4-fast/, [0.2, 0.5]],
  [/^xai:grok-code-fast/, [0.2, 1.5]],
  [/^xai:grok-4/, [3, 15]],
  [/^xai:grok-3-mini/, [0.3, 0.5]],
  [/^ollama:/, [0, 0]],
];

export function priceOf(providerId: string, overrides: Record<string, Price> = {}): Price | undefined {
  if (overrides[providerId]) return overrides[providerId];
  return TABLE.find(([re]) => re.test(providerId))?.[1];
}

export function costOf(providerId: string, inputTokens: number, outputTokens: number, overrides?: Record<string, Price>): number | undefined {
  const p = priceOf(providerId, overrides);
  return p ? (inputTokens * p[0] + outputTokens * p[1]) / 1e6 : undefined;
}
