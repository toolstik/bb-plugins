# Nested Session Count

Shows the direct-child session count beside the sidebar disclosure arrow. When BB hides the arrow on an idle expanded desktop row, the count follows the title or cross-project icon. The count takes no title space, yields to visible row actions, and uses an ellipsis if the digits exceed its allotted space. Collapsed desktop rows reclaim inline-action padding while those actions are hidden. Uses BB's live active-thread cache and excludes hidden helper sessions. Counts update when sessions are added, reparented, archived, or deleted. No network polling or persisted changes.

The enhancement targets the current Thread list plugin DOM. A future BB
markup change may require updating the CSS selector. Archived-only lists are
not supported by this version.

Build: `bb plugin build`. Disable: `bb plugin disable nested-session-count`.
