---
name: token-cost
description: Report local Codex and Claude Code token usage and estimate equivalent standard API charges for a rolling period.
---

# Token Cost

Open **Token Cost** in BB's navigation to view or reopen saved reports. Choose a period and click **Построить отчет** to create a fresh report. Opening a saved report reads its original results. The dashboard and CLI both save completed reports on the BB server.

Run `bb token-cost` for the past 30 days, or use `bb token-cost --days 7` for the past week. Add `--end 2026-12-22T14:39:00+03:00` to fix the exclusive end time. Use `--json` to get per-model counts, costs and coverage for scripts or recurring BB automations.

The command scans the BB server's local Codex and Claude Code logs, including compressed Codex archives when `zstd` is available. It uses Python 3.10 or newer on the server and opens the sources read-only. Report any missing sources, unpriced usage, or coverage warnings shown by the command.

The estimate applies the plugin's dated public standard API rates to observed usage. It assumes the same cache read volume. Quote the estimate as a range when cache write duration or context tiers are uncertain. The report covers API token charges, with Auto-review and models without known rates recorded as unpriced usage.
