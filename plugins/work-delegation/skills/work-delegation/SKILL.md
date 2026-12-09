---
name: work-delegation
description: Delegate substantial BB work before large reads, research, implementation, or noisy validation. Give bounded work to isolated agents and keep the main thread's context small.
---

# Work delegation

Delegate as soon as you can state a useful brief. Use one worker for a single substantial task, parallel workers for independent units, and a sequence for tasks that use each other's results. Keep writing targets separate or give overlapping edits to one worker. Handle quick clarifications and bounded lookups in the main thread.

## Start the work

- Give each worker the goal, relevant paths or sources, user constraints, write boundaries, success criteria, and checks to run. Include only the background that task needs. In BB, write briefs to workers in English and ask them to follow the user's language and style for deliverables.
- Use the provider's native subagent tool when available and allowed. Otherwise start a child with `bb thread spawn --project "$BB_PROJECT_ID" --environment "$BB_ENVIRONMENT_ID" --parent-self --title "<short task>" --prompt-file <brief-path>`. Use the parent's environment for shared state or read-only work. When separate writers need isolated Git worktrees, use `--new-environment worktree` in place of `--environment` and specify how their results will be integrated.
- Keep the user's scope and permissions in every handoff. Ask a worker to delegate further only when its brief calls for it. If neither mechanism can run, keep the user informed and carry on with bounded reads and summarized tool output where authorized.

## Reuse a BB child thread

- As the coordinating agent, run `bb thread context "$child" --json` just before sending a new follow-up. Use `usage.usedTokens / usage.modelContextWindow`, including estimates. Below 75%, send as usual. If usage is missing or unusable, treat it as unknown and send as usual without speculative compaction.
- At 75% or higher, compact only an unarchived, idle child with no pending interactions, background work, or queued messages. Check `bb thread show "$child" --json`, `bb thread interactions list "$child" --json`, `bb thread background-tasks list "$child" --json`, and `bb thread queue list "$child" --json`. If the child is busy or blocked, hold the new follow-up outside the queue until existing work settles on that child, then recheck context and state.
- For an eligible child still at or above 75%, record the last event sequence using `bb thread log "$child" --all --json | jq 'last.seq // 0'` and request `bb thread compact "$child" --json`. The compact command acknowledges submission. Keep the follow-up unsent while you verify the outcome of that compaction turn with `bb thread log "$child" --json --after-seq "$seq"`. Before sending, check that the child is still eligible. Use a newer `thread/contextWindowUsage/updated` event from the compaction turn to distinguish a fresh measurement from cached usage. Codex can complete a `contextCompaction` item and its turn before reporting a fresh usage reading. In that case, reuse the child once on verified success and measure again before the next follow-up.
- If compaction is unsupported, fails, or leaves too little room for the follow-up, send the still-unsent follow-up to a fresh sibling once existing work has settled. Treat a fresh measurement at or above 75% as too little room. If the result is uncertain, resolve the compaction turn before sending. Use `bb thread spawn --project "$project" --environment "$environment" --parent-thread "$parent" --provider "$provider" --prompt-file "$brief" --json` with the original child's IDs. Carry forward any explicitly selected execution settings that still apply. Pass the goal, scope and constraints, completed work, accepted decisions, relevant paths, and remaining work in the brief. Track the new worker after BB confirms creation.
- Use `--json` when sending a follow-up. Both `sent` and `queued` count as accepted. Keep accepted follow-ups on their original child. If delivery is uncertain, use the queue and event log to confirm non-delivery before retrying or assigning the brief elsewhere. If sibling creation is uncertain, verify the outcome with `bb thread list --parent-thread "$parent" --include-hidden --json` before spawning again.

## Handle results

- Ask for up to five lines covering the outcome, decisive evidence or checks, any blocker or decision, and links or paths to deliverables. Keep full reports, logs, and diffs in the worker thread or in artifacts.
- Run useful independent work while workers run. Use the final BB child notification as the report. When your next step depends on a worker, use `bb thread wait <id>` and `bb thread output <id>` to collect the result if it has not arrived. Inspect a specific artifact or log excerpt when needed for a decision.
- Keep the goal, milestone status, decisions, and accepted results in the main thread. Verify the combined outcome against the user's request and give them the finished deliverable.
