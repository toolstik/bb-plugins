---
name: thread-kanban
description: Update the current bb thread's Kanban card as work starts, waits for input, or completes.
---

Use the `thread_kanban_move` tool in the current thread. If the tool is unavailable, run `bb thread-kanban move <column>` from the thread's shell. Use `bb thread-kanban status` to check the current column.

- Move to `active` when you start or resume substantive work.
- Move to `waiting` when you need input, approval, or an external dependency before you can make more progress. Explain the blocker to the user.
- Move to `done` after completing and verifying the requested outcome.

Update your own thread at milestones. Follow the user's direction about when to move a card.
