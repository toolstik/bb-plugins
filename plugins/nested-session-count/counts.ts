type Thread = { id: string; parentThreadId: string | null; isHidden: boolean };

const threadRow = "[data-sidebar-rename-row].bb-sidebar-hover-actions-row";
const trailingSlot = "[data-sidebar-thread-trailing] > span > span";

export function countChildren(threads: readonly Thread[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const thread of threads) {
    if (!thread.isHidden && thread.parentThreadId) {
      counts.set(thread.parentThreadId, (counts.get(thread.parentThreadId) ?? 0) + 1);
    }
  }
  return counts;
}

export function countStyles(counts: ReadonlyMap<string, number>): string {
  const countRules = [...counts].map(([id, count]) => {
    const status = `${threadRow}:has(> span > a[data-sidebar-thread-id="${CSS.escape(id)}"]) > ${trailingSlot} > .bb-sidebar-hover-actions-fade`;
    return `${status} {
      flex-direction: column; gap: 1px;
    }
    ${status}::after {
      content: "${count}"; font-size: 9px; line-height: 1;
      font-variant-numeric: tabular-nums; font-weight: 400;
      color: var(--muted-foreground); pointer-events: none;
      max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
    }`;
  }).join("\n");

  // Match BB's hover and keyboard activation and the row's own open actions.
  const openActions = `${trailingSlot} > .bb-sidebar-hover-actions[data-sidebar-hover-actions-open="true"]`;
  return `${countRules}
  @media (hover: hover) {
    ${threadRow}:not(:hover, :has(:focus-visible), :has(> ${openActions}))
      > span[class~="pr-(--bb-sidebar-hover-actions-inset)"]:has(> a[data-sidebar-thread-id]) {
      padding-right: 0;
    }
  }`;
}
