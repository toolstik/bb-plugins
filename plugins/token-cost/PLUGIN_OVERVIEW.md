See how much your recent Codex and Claude Code work would cost at standard API token prices.

## Usage

Open **Token Cost** from BB's navigation to choose a period and calculate the report. The dashboard shows the estimated cost range, token categories, usage by model and coverage warnings.

The command line offers the same report and supports a fixed end time for reproducible automation.

```sh
bb token-cost
bb token-cost --days 7
bb token-cost --days 30 --end 2026-12-22T14:39:00+03:00 --json
```

The report breaks down usage by provider and model, including uncached input, cache reads, cache writes, output and long-context charges. Its JSON output also includes source coverage, unpriced models and the date and sources of the rate table.

## Requirements

Run bb under the account that owns the local provider logs. The BB server needs Python 3.10 or newer and `zstd` on its PATH to read compressed Codex archives. The plugin uses local logs, retained BB usage metadata and a dated rate table bundled with the plugin. The report reflects logs available on the BB server.
