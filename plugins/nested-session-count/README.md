# Nested Session Count

Shows the direct-child session count in centered 11px text beside the sidebar disclosure arrow, including while the row is hovered, focused, or showing an open menu. When BB hides an expanded desktop row's arrow, the count follows the title or cross-project icon. Collapsed desktop rows reclaim inline-action padding while those actions are hidden. With actions visible, the count uses the row gap first and takes only the remaining space it needs from the title. Counts that exceed the available label width use an ellipsis. Uses BB's live active-thread cache and excludes hidden helper sessions. Counts update when sessions are added, reparented, archived, or deleted. No network polling or persisted changes.

The enhancement targets the current Thread list plugin DOM. A future BB
markup change may require updating the CSS selector. Archived-only lists are
not supported by this version.

Build: `bb plugin build`. Disable: `bb plugin disable nested-session-count`.
