type Thread = { id: string; parentThreadId: string | null; isHidden: boolean };

const threadRow = "[data-sidebar-rename-row].bb-sidebar-hover-actions-row";
const trailing = "[data-sidebar-thread-trailing]";
const status = `${trailing}:not(.hidden) > span > span > .bb-sidebar-hover-actions-fade`;
const openActions = `${trailing} > span > span > .bb-sidebar-hover-actions[data-sidebar-hover-actions-open="true"]`;
const disclosure = "button[data-sidebar-rename-anchor][aria-expanded]:enabled";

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
    const titleLink = `a[data-sidebar-thread-id="${CSS.escape(id)}"]`;
    const items = `> span:has(> ${titleLink}) > span`;
    const row = `${threadRow}:has(> span > ${titleLink}):has(> span > span > ${disclosure}):has(> ${status}):not([data-sidebar-touch-armed="true"], :has(:focus-visible), :has(> ${openActions}))`;
    const idleItems = `${row}:not(:hover) ${items}`;
    const beforeHiddenArrow = `:is(span:has(> .bb-thread-title), [data-sidebar-thread-cross-project]):has(+ ${disclosure}[aria-expanded="true"].bb-sidebar-hover-actions-collapse)`;

    // BB leaves 8px between the content and the 28px slot. Its 16px status sits at the far edge.
    const countLabel = `content: "${count}"; position: absolute;
      inset-inline-start: calc(100% + 0.0625rem); inset-block-start: 50%; transform: translateY(-50%);
      max-inline-size: 1.1875rem; font-size: 0.5625rem; line-height: 1;
      font-variant-numeric: tabular-nums; font-weight: 400;
      color: var(--muted-foreground); pointer-events: none;
      overflow: hidden; white-space: nowrap; text-overflow: ellipsis;`;

    return `${row} > ${status} {
      justify-content: flex-end;
    }
    @media (hover: hover) {
      ${idleItems} > ${disclosure}[aria-expanded="false"]::before,
      ${idleItems} > ${beforeHiddenArrow}::after {
        ${countLabel}
      }
    }
    @media (hover: none) {
      ${row} ${items} > ${disclosure}::before {
        ${countLabel}
      }
    }`;
  }).join("\n");

  // Match BB's hover and keyboard activation and the row's own open actions.
  return `${countRules}
  @media (hover: hover) {
    ${threadRow}:not(:hover, :has(:focus-visible), :has(> ${openActions}))
      > span[class~="pr-(--bb-sidebar-hover-actions-inset)"]:has(> a[data-sidebar-thread-id]) {
      padding-right: 0;
    }
  }`;
}
