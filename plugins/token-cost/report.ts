import type { CostReport, UsageReport, UsdRange } from "./pricing";

export interface Usage extends UsageReport {
  window: {
    start_inclusive: string;
    end_exclusive: string;
  };
  warnings?: readonly string[];
  coverage?: {
    warnings?: readonly string[];
    sources?: Record<string, {
      status: string;
      zstd_unavailable?: number;
      zstd_failed_archives?: number;
    }>;
    bb_providers?: Record<string, { session_ids_without_usage_records?: number }>;
  };
  [key: string]: unknown;
}

const count = new Intl.NumberFormat("en-US");
const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const maxModelRows = 30;

function usdRange(range: UsdRange): string {
  const low = currency.format(range.low_usd);
  const high = currency.format(range.high_usd);
  return low === high ? low : `${low} to ${high}`;
}

export function formatReport(usage: Usage, estimate: CostReport): string {
  const tokens = usage.observed_totals;
  const input = tokens.uncached_input_tokens + tokens.cache_write_input_tokens + tokens.cache_read_input_tokens;
  const cacheHit = input ? ` (${(100 * tokens.cache_read_input_tokens / input).toFixed(1)}% of input)` : "";
  const priced = estimate.priced_tokens.total_tokens > 0;
  const title = priced ? `Estimated API token cost: ${usdRange(estimate.totals)}` : "No priced token usage in this period.";
  const rows = [...estimate.by_model].sort((left, right) => right.total_tokens - left.total_tokens);
  const warnings = [...new Set([...(usage.warnings ?? []), ...(usage.coverage?.warnings ?? [])])];
  for (const [name, source] of Object.entries(usage.coverage?.sources ?? {})) {
    if (source.status !== "ok") warnings.push(`${name} source is ${source.status}.`);
    if (source.zstd_unavailable) warnings.push(`Install zstd on the BB server to read ${source.zstd_unavailable} compressed archive(s).`);
    if (source.zstd_failed_archives) warnings.push(`${source.zstd_failed_archives} compressed archive(s) could not be decoded.`);
  }
  for (const [provider, coverage] of Object.entries(usage.coverage?.bb_providers ?? {})) {
    const missing = coverage.session_ids_without_usage_records;
    if (missing) warnings.push(`${count.format(missing)} ${provider} session(s) in BB had no token records.`);
  }
  const lines = [
    title,
    `Period (end exclusive): ${usage.window.start_inclusive} to ${usage.window.end_exclusive}`,
    `Observed on the BB server: ${count.format(tokens.total_tokens)} tokens`,
    "",
    `Uncached input    ${count.format(tokens.uncached_input_tokens)}`,
    `Cache reads       ${count.format(tokens.cache_read_input_tokens)}${cacheHit}`,
    `Cache writes      ${count.format(tokens.cache_write_input_tokens)}`,
    `Output            ${count.format(tokens.output_tokens)}`,
  ];
  if (priced) {
    lines.push(`Known long-context premium included: ${usdRange(estimate.totals.known_long_context_premium_usd)}`);
  }
  if (estimate.unpriced_tokens.total_tokens) {
    lines.push(`Unpriced usage: ${count.format(estimate.unpriced_tokens.total_tokens)} tokens`);
  }
  if (rows.length) {
    lines.push("", "Provider / model | Tokens | Estimated API cost");
    for (const row of rows.slice(0, maxModelRows)) {
      lines.push(`${row.provider} / ${row.model} | ${count.format(row.total_tokens)} | ${row.cost ? usdRange(row.cost) : "unpriced"}`);
    }
    if (rows.length > maxModelRows) lines.push(`${rows.length - maxModelRows} more models in --json output.`);
  }
  if (warnings.length) lines.push("", ...warnings.slice(0, 20).map(warning => `Coverage: ${warning}`));
  lines.push("", `Standard USD token rates as of ${estimate.pricing_as_of}, assuming the observed cache reads.`);
  lines.push("Use --json for coverage, rate sources and pricing assumptions.");
  return lines.join("\n");
}
