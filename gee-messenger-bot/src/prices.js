// Claude API prices, USD per million tokens (platform.claude.com pricing, checked 29 Nov 2026).
// [input, output, cache read, cache write 5 min, cache write 1 h]
export const PRICES = {
  "claude-opus-5-5": [4, 20, 0.2, 5, 8],
  "claude-sonnet-5-5": [2, 10, 0.1, 2.5, 4],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125, 0.2], // prompts up to 100k tokens (ours are ~30-40k)
  // models a refusal fallback or AI_MODEL may use (longer ids first: prefixes are matched in order)
  "claude-fable-5-2": [8, 40, 0.2, 10, 16],
  "claude-opus-5": [5, 25, 0.5, 6.25, 10],
  "claude-sonnet-5": [2, 10, 0.2, 2.5, 4],
  "claude-opus-4-8": [5, 25, 0.5, 6.25, 10],
};

export const priceOf = (model) => PRICES[Object.keys(PRICES).find((k) => String(model || "").startsWith(k))] || null;

/** USD for one request's usage {input, output, cache_read, cache_write}; null when the model has no price here. */
export function costOf(usage, model, ttl = "1h") {
  const p = priceOf(model);
  if (!p || !usage) return null;
  const [pi, po, pr, w5, w1] = p;
  return ((usage.input || 0) * pi + (usage.output || 0) * po + (usage.cache_read || 0) * pr + (usage.cache_write || 0) * (ttl === "1h" ? w1 : w5)) / 1e6;
}
