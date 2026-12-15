Open Thread Kanban in the bb navigation rail to see which threads are active, waiting, or done. Filter by project, hide child threads or the Done column, group by project, or put pinned threads in the first swimlane. Click a swimlane heading to collapse its cards. Open any thread directly from its card.

## Moving cards

Visible threads appear in Active until someone moves them. Drag cards between columns to change their status or within a column and swimlane to set their order. Use the checkmark to move a card straight to Done. Agents use `thread_kanban_move` or `bb thread-kanban move` to update their own cards at work milestones.

bb stores the column with the thread and updates open boards as cards move. The client remembers the board filters, grouping, and card order between sessions. Archiving takes a thread off the board and restoring it brings back its card.
