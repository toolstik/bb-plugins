import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { CostReport } from "./pricing";
import type { Usage } from "./report";

const count = z.number().int().nonnegative();
const tokenCounts = z.object({
  uncached_input_tokens: count,
  cache_read_input_tokens: count,
  cache_write_input_tokens: count,
  output_tokens: count,
  reasoning_output_tokens_subset: count,
  total_tokens: count,
});
const modelUsage = tokenCounts.extend({ provider: z.string(), model: z.string() });
const usd = z.number().nonnegative();
const range = z.object({ low_usd: usd, high_usd: usd });
const price = range.extend({
  long_context_premium_usd: range,
  known_long_context_premium_usd: range,
});
const window = z.object({
  start_inclusive: z.iso.datetime({ offset: true }),
  end_exclusive: z.iso.datetime({ offset: true }),
});

const usageEnvelope = z.object({
  observed_totals: tokenCounts,
  window,
  by_model: z.array(modelUsage),
});

const estimateEnvelope = z.object({
  totals: price,
  priced_tokens: tokenCounts,
  unpriced_tokens: tokenCounts,
  pricing_as_of: z.iso.date(),
  by_model: z.array(modelUsage.extend({ cost: price.nullable() })),
});

export const reportSchema = z.object({
  schemaVersion: z.literal(1),
  usage: z.custom<Usage>(value => usageEnvelope.safeParse(value).success),
  estimate: z.custom<CostReport>(value => estimateEnvelope.safeParse(value).success),
});

const daysInput = z.strictObject({ days: z.number().int().min(1).max(366) });
const id = z.number().int().positive();
const summary = z.object({
  id,
  createdAt: z.iso.datetime(),
  days: daysInput.shape.days,
  start: window.shape.start_inclusive,
  end: window.shape.end_exclusive,
  totalTokens: count,
  lowUsd: usd.nullable(),
  highUsd: usd.nullable(),
});
const saved = z.object({ entry: summary, report: reportSchema });

export const tokenCostRpcContract = defineRpcContract({
  report: {
    input: daysInput,
    output: reportSchema,
  },
  generate: { input: daysInput, output: saved },
  history: {
    input: z.strictObject({ before: id.optional() }),
    output: z.object({ entries: z.array(summary), nextBefore: id.nullable() }),
  },
  savedReport: { input: z.strictObject({ id }), output: saved },
});

export type TokenCostReport = z.output<typeof reportSchema>;
export type TokenCostRpcContract = typeof tokenCostRpcContract;
export type SavedReportSummary = z.output<typeof summary>;
export type SavedTokenCostReport = z.output<typeof saved>;
