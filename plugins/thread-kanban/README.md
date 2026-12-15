# Thread Kanban

Open **Thread Kanban** from bb's navigation rail. The board shows visible, unarchived threads. Click a card's title to open its thread.

Use the controls above the board to filter by project. Turn off **Show child threads** to hide child threads and count only the remaining cards. Choose **Project** under **Group by** to put each project's cards in a horizontal swimlane across the status columns.

Drag a card to another column to move it. With a keyboard or touch, activate the card's grip and choose a destination column.

New cards start in **Backlog**. The other columns are **In progress**, **Blocked**, and **Done**. bb saves a card's column on its thread, and open boards update when a person or agent moves it.

## Agent and CLI usage

Agents use `thread_kanban_move` to update their current card. In a bb thread shell, both commands default to the current thread. Append a thread ID when running them elsewhere.

```sh
bb thread-kanban status
bb thread-kanban move in-progress
bb thread-kanban move blocked
bb thread-kanban move done
bb thread-kanban move backlog
bb thread-kanban status <thread-id> --json
bb thread-kanban move done <thread-id> --json
```

## Install and build

Install from the toolstik marketplace with `bb plugin install thread-kanban@toolstik`.

From this directory, install development dependencies with `npm ci`, run `npx tsc --noEmit`, and build with `bb plugin build`.
