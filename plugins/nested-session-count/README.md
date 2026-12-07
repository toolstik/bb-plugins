# Nested Session Count

Shows the direct-child session count in the sidebar status slot for expanded and collapsed parents. When a status indicator is present, the count appears below it. On hover-capable desktops, collapsed rows use the space reserved for inline actions while those actions are hidden. Uses BB's live active-thread cache and excludes hidden helper sessions. Counts update when sessions are added, reparented, archived, or deleted. No network polling or persisted changes.

The enhancement targets the current Thread list plugin DOM. A future BB
markup change may require updating the CSS selector. Archived-only lists are
not supported by this version.

Build: `bb plugin build`. Disable: `bb plugin disable nested-session-count`.
