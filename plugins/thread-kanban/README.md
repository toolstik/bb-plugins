# Thread Kanban

Open **Thread Kanban** from bb's navigation rail. The board shows visible, unarchived threads. Click a card's title to open its thread.

Use the controls above the board to filter by project. Turn off **Show child threads** to hide child threads and turn on **Hide Done** to hide completed threads and their column. Counts reflect the remaining cards. Choose **Project** under **Group by** to put each project's cards in a horizontal swimlane. Turn on **Show pinned separately** to put matching pinned threads in the first swimlane. Click a swimlane heading to collapse or expand its cards.

Drag a card to another column to change its status. Drop it before or after another card in the same column and swimlane to reorder it. Select the checkmark on an Active or Waiting card to move it straight to Done, including when the Done column is hidden. The bb client keeps board preferences and card order when you leave the board or restart bb.

With a keyboard, focus a card's title and press Space to choose a status. Press Escape to cancel or Enter on the title to open the thread.

New cards start in **Active**. Move a thread to **Waiting** while it needs a response or dependency, or **Done** when work is complete. bb saves a card's column on its thread, and open boards update when a person or agent moves it. Existing Backlog and In progress cards appear in Active, and existing Blocked cards appear in Waiting.

## Agent and CLI usage

Agents use `thread_kanban_move` to update their current card. In a bb thread shell, both commands default to the current thread. Append a thread ID when running them elsewhere.

```sh
bb thread-kanban status
bb thread-kanban move active
bb thread-kanban move waiting
bb thread-kanban move done
bb thread-kanban status <thread-id> --json
bb thread-kanban move done <thread-id> --json
```

## Install and build

Install from the toolstik marketplace with `bb plugin install thread-kanban@toolstik`.

From this directory, install development dependencies with `npm ci`, run `npx tsc --noEmit`, and build with `bb plugin build`.
