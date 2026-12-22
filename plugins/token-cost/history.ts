import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { SavedReportSummary, SavedTokenCostReport, TokenCostReport } from "./contract";

const pageSize = 20;
const summaryColumns = `
  id, created_at AS createdAt, days, period_start AS start, period_end AS end,
  total_tokens AS totalTokens, low_usd AS lowUsd, high_usd AS highUsd
`;

export function openHistory(storage: BbPluginApi["storage"]) {
  const db = storage.database();
  storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL,
      days INTEGER NOT NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      total_tokens INTEGER NOT NULL,
      low_usd REAL,
      high_usd REAL,
      payload TEXT NOT NULL
    )`,
  ]);

  const insert = db.prepare(`INSERT INTO reports (
    created_at, days, period_start, period_end, total_tokens, low_usd, high_usd, payload
  ) VALUES (@createdAt, @days, @start, @end, @totalTokens, @lowUsd, @highUsd, @payload)`);
  const page = db.prepare(`SELECT ${summaryColumns} FROM reports WHERE id < ? ORDER BY id DESC LIMIT ?`);
  const get = db.prepare(`SELECT ${summaryColumns}, payload FROM reports WHERE id = ?`);

  return {
    save(days: number, report: TokenCostReport): SavedTokenCostReport {
      const priced = report.estimate.priced_tokens.total_tokens > 0;
      const summary = {
        createdAt: new Date().toISOString(),
        days,
        start: report.usage.window.start_inclusive,
        end: report.usage.window.end_exclusive,
        totalTokens: report.usage.observed_totals.total_tokens,
        lowUsd: priced ? report.estimate.totals.low_usd : null,
        highUsd: priced ? report.estimate.totals.high_usd : null,
      };
      const result = insert.run({ ...summary, payload: JSON.stringify(report) });
      return { entry: { id: Number(result.lastInsertRowid), ...summary }, report };
    },
    list(before = Number.MAX_SAFE_INTEGER) {
      const rows = page.all(before, pageSize + 1) as SavedReportSummary[];
      const entries = rows.slice(0, pageSize);
      return { entries, nextBefore: rows.length > pageSize ? entries[pageSize - 1].id : null };
    },
    get(id: number): SavedTokenCostReport | undefined {
      const row = get.get(id) as (SavedReportSummary & { payload: string }) | undefined;
      if (!row) return undefined;
      const { payload, ...entry } = row;
      return { entry, report: JSON.parse(payload) as TokenCostReport };
    },
  };
}
