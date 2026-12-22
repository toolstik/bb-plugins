export interface TokenCounts {
  uncached_input_tokens: number;
  cache_read_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens_subset: number;
  total_tokens: number;
}

export interface ModelUsage extends TokenCounts {
  provider: string;
  model: string;
}

export interface ContextUsage extends ModelUsage {
  input_context: "short" | "long" | "unknown" | "non_openai";
  records?: number;
}

export interface ClaudeCacheWriteDuration {
  provider: string;
  model: string;
  cache_write_5_minute_tokens_reported: number;
  cache_write_1_hour_tokens_reported: number;
  cache_write_duration_unknown_tokens: number;
  messages_with_unallocated_cache_writes?: number;
}

export interface UsageReport {
  observed_totals: TokenCounts;
  by_model: readonly ModelUsage[];
  codex_input_context?: {
    long_threshold_exclusive_input_tokens: number;
    by_model: readonly ContextUsage[];
  };
  claude_cache_write_duration_by_model?: readonly ClaudeCacheWriteDuration[];
}

export interface UsdRange {
  low_usd: number;
  high_usd: number;
}

export interface PricedCost extends UsdRange {
  /** Increase relative to short rates with the same cache-write scenario. */
  long_context_premium_usd: UsdRange;
  /** Increase attributable to requests explicitly classified as long. */
  known_long_context_premium_usd: UsdRange;
}

export type UnpricedReason = "no_public_standard_rate" | "no_public_cache_read_rate";

export interface ModelCost extends ModelUsage {
  api_model: string | null;
  cost: PricedCost | null;
  unpriced_reason: UnpricedReason | null;
  notes: string[];
}

export interface CostReport {
  pricing_as_of: string;
  pricing_version: string;
  source_urls: readonly string[];
  assumptions: readonly string[];
  observed_totals: TokenCounts;
  by_model: ModelCost[];
  /** The sum for priced observations only. */
  totals: PricedCost;
  priced_tokens: TokenCounts;
  unpriced_tokens: TokenCounts;
  /** Observed tokens with no provider and model allocation, included in unpriced_tokens. */
  unattributed_tokens: TokenCounts;
  unpriced_models: Array<Pick<ModelCost, "provider" | "model" | "total_tokens" | "unpriced_reason">>;
}

export const PRICING_AS_OF = "2026-12-22";
export const PRICING_VERSION = "2026-12-22.1";
export const OPENAI_LONG_CONTEXT_THRESHOLD = 272_000;
const CLAUDE_HAIKU_55_CONTEXT_THRESHOLD = 100_000;

const SOURCE_URLS = [
  "https://developers.openai.com/api/docs/pricing.md#text-tokens",
  "https://developers.openai.com/api/docs/guides/prompt-caching",
  "https://developers.openai.com/api/docs/deprecations",
  "https://developers.openai.com/api/docs/models/gpt-5.5",
  "https://developers.openai.com/api/docs/models/gpt-5.4",
  "https://developers.openai.com/api/docs/models/gpt-5.2-codex",
  "https://developers.openai.com/api/docs/models/gpt-5.1-codex",
  "https://developers.openai.com/api/docs/models/gpt-5.1-codex-max",
  "https://developers.openai.com/api/docs/models/gpt-5.1-codex-mini",
  "https://developers.openai.com/api/docs/models/gpt-5-codex",
  "https://developers.openai.com/api/docs/models/codex-mini-latest",
  "https://platform.claude.com/docs/en/about-claude/pricing",
  "https://platform.claude.com/docs/en/models/overview",
  "https://platform.claude.com/docs/en/build-with-claude/prompt-caching",
] as const;

const ASSUMPTIONS = [
  "Hypothetical first-party API token costs at global Standard rates on the pricing date. Subscription, gateway, tool, regional, and other service-tier charges are outside scope.",
  "Observed token categories are disjoint, except reasoning, which is a subset of output. Cache reads retain their observed counts in every scenario.",
  "OpenAI reported writes with unknown lifetime range from 30 minutes to 12 hours. For models with write charges, uncached input may include unreported writes. The high scenario treats all such input as 30-minute writes. Unreported 12-hour writes could cost more.",
  "Anthropic reported writes use the observed 5-minute or 1-hour rate where known. Unknown-duration writes range from 5 minutes to 1 hour.",
  "OpenAI long rates apply to the whole request when total input exceeds 272,000 tokens. Unclassified usage of a tiered model ranges from short to long rates.",
  "Claude Haiku 5.5 uses a separate 100,000-input-token threshold including reads and writes. The pricing range spans both rates when aggregate input exceeds that threshold.",
  "LiteLLM labels explicitly mapped below are upstream pricing proxies. Exact model IDs and verified mappings are eligible, and other labels remain unpriced.",
  "The estimate covers observed usage with public rates. Usage gaps outside observed totals carry no inferred token counts or costs.",
] as const;

interface Rates {
  input: number;
  cacheRead: number | undefined;
  output: number;
  writeShort?: number;
  writeLong?: number;
}

interface ModelRate {
  api: "openai" | "anthropic";
  short: Rates;
  long?: Rates;
}

function openAI(
  input: number,
  cacheRead: number | undefined,
  output: number,
  { longContext = false, paidWrites = false } = {},
): ModelRate {
  const rates = (input: number, cacheRead: number | undefined, output: number): Rates => ({
    input,
    cacheRead,
    output,
    ...(paidWrites ? { writeShort: input * 1.25, writeLong: input * 2.5 } : {}),
  });
  return {
    api: "openai",
    short: rates(input, cacheRead, output),
    ...(longContext ? { long: rates(input * 2, cacheRead === undefined ? undefined : cacheRead * 2, output * 1.5) } : {}),
  };
}

function anthropic(input: number, cacheRead: number, output: number): ModelRate {
  return {
    api: "anthropic",
    short: { input, cacheRead, output, writeShort: input * 1.25, writeLong: input * 2 },
  };
}

const longContext = { longContext: true };
const longContextWithWrites = { longContext: true, paidWrites: true };
const gpt55 = openAI(5, 0.5, 30, longContext);
const gpt54 = openAI(2.5, 0.25, 15, longContext);
const claudeOpus55 = anthropic(4, 0.20, 20);
const claudeSonnet55 = anthropic(2, 0.10, 10);
const claudeOpus5 = anthropic(5, 0.50, 25);
const claudeHaiku45 = anthropic(1, 0.10, 5);
const claudeHaiku55: ModelRate = {
  ...anthropic(0.10, 0.01, 0.50),
  long: anthropic(0.50, 0.05, 2.50).short,
};

// USD per million text tokens. No prefix or date-suffix fallbacks.
const MODEL_RATES = new Map<string, ModelRate>([
  ["gpt-6.3-astra", openAI(8, 0.40, 40, longContextWithWrites)],
  ["gpt-6.2-astra", openAI(8, 0.40, 40, longContextWithWrites)],
  ["gpt-6.2-sol", openAI(2, 0.10, 10, longContextWithWrites)],
  ["gpt-6.1-sol", openAI(2, 0.10, 10, longContextWithWrites)],
  ["gpt-6.1-terra", openAI(1, 0.05, 5, longContextWithWrites)],
  ["gpt-6-astra", openAI(10, 1, 50, longContextWithWrites)],
  ["gpt-6-sol", openAI(2, 0.20, 10, longContextWithWrites)],
  ["gpt-6-luna", openAI(0.10, 0.01, 0.50, longContextWithWrites)],
  ["gpt-5.6-sol", openAI(5, 0.50, 30, longContextWithWrites)],
  ["gpt-5.6-terra", openAI(2, 0.20, 12, longContextWithWrites)],
  ["gpt-5.6-luna", openAI(0.20, 0.02, 1.20, longContextWithWrites)],
  ["gpt-5.5", gpt55],
  ["gpt-5.5-2026-04-23", gpt55],
  ["gpt-5.5-pro", openAI(30, undefined, 180, longContext)],
  ["gpt-5.4", gpt54],
  ["gpt-5.4-2026-03-05", gpt54],
  ["gpt-5.4-pro", openAI(30, undefined, 180, longContext)],
  ["gpt-5.4-mini", openAI(0.75, 0.075, 4.50)],
  ["gpt-5.4-nano", openAI(0.20, 0.02, 1.25)],
  ["gpt-5.2", openAI(1.75, 0.175, 14)],
  ["gpt-5.2-pro", openAI(21, undefined, 168)],
  ["gpt-5.1", openAI(1.25, 0.125, 10)],
  ["gpt-4.1", openAI(2, 0.50, 8)],
  ["gpt-4.1-mini", openAI(0.40, 0.10, 1.60)],
  ["gpt-4o", openAI(2.50, 1.25, 10)],
  ["gpt-4o-mini", openAI(0.15, 0.075, 0.60)],
  ["gpt-5.3-codex", openAI(1.75, 0.175, 14)],
  ["gpt-5.2-codex", openAI(1.75, 0.175, 14)],
  ["gpt-5.1-codex", openAI(1.25, 0.125, 10)],
  ["gpt-5.1-codex-max", openAI(1.25, 0.125, 10)],
  ["gpt-5-codex", openAI(1.25, 0.125, 10)],
  ["gpt-5.1-codex-mini", openAI(0.25, 0.025, 2)],
  ["codex-mini-latest", openAI(1.50, 0.375, 6)],
  ["claude-opus-5-6", claudeOpus55],
  ["claude-opus-5-5", claudeOpus55],
  ["claude-sonnet-5-6", claudeSonnet55],
  ["claude-sonnet-5-5", claudeSonnet55],
  ["claude-haiku-5-5", claudeHaiku55],
  ["claude-fable-5-2", anthropic(8, 0.20, 40)],
  ["claude-fable-5-1", anthropic(10, 0.25, 50)],
  ["claude-fable-5", anthropic(10, 1, 50)],
  ["claude-opus-5", claudeOpus5],
  ["claude-opus-4-8", claudeOpus5],
  ["claude-opus-4-7", claudeOpus5],
  ["claude-opus-4-6", claudeOpus5],
  ["claude-opus-4-5", claudeOpus5],
  ["claude-opus-4-5-20251101", claudeOpus5],
  ["claude-sonnet-5", anthropic(2, 0.20, 10)],
  ["claude-sonnet-4-6", anthropic(3, 0.30, 15)],
  ["claude-haiku-4-5", claudeHaiku45],
  ["claude-haiku-4-5-20251001", claudeHaiku45],
]);

function modelKey(row: { provider: string; model: string }): string {
  return JSON.stringify([row.provider, row.model]);
}

const GATEWAY_MODELS = new Map<string, string>([
  [modelKey({ provider: "litellm-codex", model: "01 Top - OpenAI - GPT-5.6 Sol" }), "gpt-5.6-sol"],
  [modelKey({ provider: "litellm-codex", model: "01 Top - Anthropic - Claude Opus 5.5" }), "claude-opus-5-5"],
  [modelKey({ provider: "litellm-claude-code", model: "01 Top - Anthropic - Claude Opus 5.5" }), "claude-opus-5-5"],
]);

const TOKEN_FIELDS = [
  "uncached_input_tokens",
  "cache_read_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens_subset",
  "total_tokens",
] as const;

function zeroTokens(): TokenCounts {
  return {
    uncached_input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens_subset: 0,
    total_tokens: 0,
  };
}

function inputTokens(tokens: TokenCounts): number {
  return tokens.uncached_input_tokens + tokens.cache_read_input_tokens + tokens.cache_write_input_tokens;
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validTokens(tokens: TokenCounts): boolean {
  return TOKEN_FIELDS.every((field) => validCount(tokens[field]))
    && tokens.total_tokens === inputTokens(tokens) + tokens.output_tokens
    && tokens.reasoning_output_tokens_subset <= tokens.output_tokens;
}

function addTokens(target: TokenCounts, source: TokenCounts): void {
  for (const field of TOKEN_FIELDS) target[field] += source[field];
}

function subtractTokens(total: TokenCounts, used: TokenCounts): TokenCounts {
  const remaining = zeroTokens();
  for (const field of TOKEN_FIELDS) remaining[field] = total[field] - used[field];
  return remaining;
}

function groupByModel<T extends { provider: string; model: string }>(rows: readonly T[]): Map<string, [T, ...T[]]> {
  const groups = new Map<string, [T, ...T[]]>();
  for (const row of rows) {
    const key = modelKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

interface ClaudeWrites {
  fiveMinute: number;
  oneHour: number;
}

function claudeWrites(rows: readonly ClaudeCacheWriteDuration[], total: number, notes: string[]): ClaudeWrites {
  const known = { fiveMinute: 0, oneHour: 0 };
  let unknown = 0;
  for (const row of rows) {
    const fiveMinute = row.cache_write_5_minute_tokens_reported;
    const oneHour = row.cache_write_1_hour_tokens_reported;
    const unallocated = row.cache_write_duration_unknown_tokens;
    if (![fiveMinute, oneHour, unallocated].every(validCount)) {
      notes.push("Invalid Claude write-duration counts. All observed writes use the unknown-duration range.");
      return { fiveMinute: 0, oneHour: 0 };
    }
    known.fiveMinute += fiveMinute;
    known.oneHour += oneHour;
    unknown += unallocated;
  }
  if (known.fiveMinute + known.oneHour + unknown > total) {
    notes.push("Claude write-duration counts exceed observed writes. All observed writes use the unknown-duration range.");
    return { fiveMinute: 0, oneHour: 0 };
  }
  return known;
}

function priceTokens(tokens: TokenCounts, rate: Rates, writes?: ClaudeWrites): UsdRange {
  const fixed = tokens.cache_read_input_tokens * (rate.cacheRead ?? 0) + tokens.output_tokens * rate.output;
  const ordinary = tokens.uncached_input_tokens * rate.input;
  const shortWriteRate = rate.writeShort ?? rate.input;
  const longWriteRate = rate.writeLong ?? rate.input;
  let low = fixed + ordinary;
  let high = low;
  if (writes) {
    const known = writes.fiveMinute * shortWriteRate + writes.oneHour * longWriteRate;
    const unknown = tokens.cache_write_input_tokens - writes.fiveMinute - writes.oneHour;
    low += known + unknown * shortWriteRate;
    high += known + unknown * longWriteRate;
  } else {
    low += tokens.cache_write_input_tokens * shortWriteRate;
    high = fixed + tokens.uncached_input_tokens * shortWriteRate + tokens.cache_write_input_tokens * longWriteRate;
  }
  return { low_usd: low / 1_000_000, high_usd: high / 1_000_000 };
}

function zeroRange(): UsdRange {
  return { low_usd: 0, high_usd: 0 };
}

function zeroCost(): PricedCost {
  return { ...zeroRange(), long_context_premium_usd: zeroRange(), known_long_context_premium_usd: zeroRange() };
}

function addRange(target: UsdRange, source: UsdRange): void {
  target.low_usd += source.low_usd;
  target.high_usd += source.high_usd;
}

function addCost(target: PricedCost, source: PricedCost): void {
  addRange(target, source);
  addRange(target.long_context_premium_usd, source.long_context_premium_usd);
  addRange(target.known_long_context_premium_usd, source.known_long_context_premium_usd);
}

function priceContext(tokens: TokenCounts, rate: ModelRate, context: ContextUsage["input_context"], writes?: ClaudeWrites): PricedCost {
  const short = priceTokens(tokens, rate.short, writes);
  const result: PricedCost = { ...zeroCost(), ...short };
  if (!rate.long || context === "short") return result;

  const long = priceTokens(tokens, rate.long, writes);
  result.high_usd = long.high_usd;
  result.long_context_premium_usd.high_usd = long.high_usd - short.high_usd;
  if (context === "long") {
    result.low_usd = long.low_usd;
    result.long_context_premium_usd.low_usd = long.low_usd - short.low_usd;
    result.known_long_context_premium_usd = { ...result.long_context_premium_usd };
  }
  return result;
}

function openAIContext(usage: ModelUsage, rows: readonly ContextUsage[], notes: string[]): Array<{ tokens: TokenCounts; context: ContextUsage["input_context"] }> {
  const classified = zeroTokens();
  for (const row of rows) {
    if (!validTokens(row)) {
      notes.push("Invalid OpenAI context counts. All model usage uses the unknown-context range.");
      return [{ tokens: usage, context: "unknown" }];
    }
    addTokens(classified, row);
  }
  const remaining = subtractTokens(usage, classified);
  if (!validTokens(remaining)) {
    notes.push("OpenAI context counts do not reconcile with model totals. All model usage uses the unknown-context range.");
    return [{ tokens: usage, context: "unknown" }];
  }
  if (remaining.total_tokens > 0) notes.push("Usage outside the OpenAI context breakdown uses the unknown-context range.");
  return [
    ...rows.map((row) => ({ tokens: row, context: row.input_context })),
    { tokens: remaining, context: "unknown" },
  ];
}

/** Calculate the priced portion of a normalized usage report. Attach this result under a separate pricing key to retain the source report and its coverage gaps. */
export function calculateCost(report: UsageReport): CostReport {
  if (!validTokens(report.observed_totals)) throw new RangeError("Invalid observed token totals.");

  const context = report.codex_input_context;
  const contextMatches = context?.long_threshold_exclusive_input_tokens === OPENAI_LONG_CONTEXT_THRESHOLD;
  const contextGroups = groupByModel(contextMatches ? context.by_model : []);
  const durationGroups = groupByModel(report.claude_cache_write_duration_by_model ?? []);
  const byModel: ModelCost[] = [];
  const totals = zeroCost();
  const pricedTokens = zeroTokens();
  const unpricedModelTokens = zeroTokens();

  for (const [key, rows] of groupByModel(report.by_model)) {
    const { provider, model } = rows[0];
    const usage = { provider, model, ...zeroTokens() };
    for (const row of rows) {
      if (!validTokens(row)) throw new RangeError(`Invalid token counts for ${key}.`);
      addTokens(usage, row);
    }

    const proxy = GATEWAY_MODELS.get(key);
    const apiModel = proxy ?? model;
    const rate = MODEL_RATES.get(apiModel);
    const notes = proxy ? ["The recorded gateway label is priced as the listed upstream API model."] : [];
    if (!rate || (rate.short.cacheRead === undefined && usage.cache_read_input_tokens > 0)) {
      const reason = rate ? "no_public_cache_read_rate" : "no_public_standard_rate";
      byModel.push({ ...usage, api_model: rate ? apiModel : null, cost: null, unpriced_reason: reason, notes });
      addTokens(unpricedModelTokens, usage);
      continue;
    }

    let cost = zeroCost();
    if (rate.api === "anthropic") {
      const writes = claudeWrites(durationGroups.get(key) ?? [], usage.cache_write_input_tokens, notes);
      const haikuContext = rate.long && inputTokens(usage) > CLAUDE_HAIKU_55_CONTEXT_THRESHOLD ? "unknown" : "short";
      cost = priceContext(usage, rate, haikuContext, writes);
    } else if (rate.long) {
      if (context && !contextMatches) notes.push("OpenAI context threshold differs from the Standard pricing threshold.");
      for (const part of openAIContext(usage, contextGroups.get(key) ?? [], notes)) {
        addCost(cost, priceContext(part.tokens, rate, part.context));
      }
    } else {
      cost = priceContext(usage, rate, "short");
    }
    byModel.push({ ...usage, api_model: apiModel, cost, unpriced_reason: null, notes });
    addTokens(pricedTokens, usage);
    addCost(totals, cost);
  }

  const unpricedTokens = subtractTokens(report.observed_totals, pricedTokens);
  const unattributedTokens = subtractTokens(unpricedTokens, unpricedModelTokens);
  if (!validTokens(unattributedTokens)) throw new RangeError("Model token counts exceed or conflict with observed totals.");
  return {
    pricing_as_of: PRICING_AS_OF,
    pricing_version: PRICING_VERSION,
    source_urls: [...SOURCE_URLS],
    assumptions: [...ASSUMPTIONS],
    observed_totals: { ...report.observed_totals },
    by_model: byModel,
    totals,
    priced_tokens: pricedTokens,
    unpriced_tokens: unpricedTokens,
    unattributed_tokens: unattributedTokens,
    unpriced_models: byModel.filter((row) => row.unpriced_reason !== null).map(({ provider, model, total_tokens, unpriced_reason }) => ({
      provider, model, total_tokens, unpriced_reason,
    })),
  };
}
