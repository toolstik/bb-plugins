type Thread = { id: string; parentThreadId: string | null; isHidden: boolean };

const threadRow = "[data-sidebar-rename-row].bb-sidebar-hover-actions-row";
const trailing = "[data-sidebar-thread-trailing]";
const status = `${trailing}:not(.hidden) > span > span > .bb-sidebar-hover-actions-fade`;
const openActions = `${trailing} > span > span > .bb-sidebar-hover-actions[data-sidebar-hover-actions-open="true"]`;
const disclosure = "button[data-sidebar-rename-anchor][aria-expanded]:enabled";
const revealsArrow = ":is(:hover, :has(:focus-visible))";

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
    const row = `${threadRow}:has(> span > ${titleLink}):has(> span > span > ${disclosure}):has(> ${status}):not([data-sidebar-touch-armed="true"])`;
    const arrow = `${row} ${items} > ${disclosure}`;
    const hiddenItems = `${row}:not(${revealsArrow}) ${items}`;
    const hiddenArrow = `${disclosure}[aria-expanded="true"].bb-sidebar-hover-actions-collapse`;
    const precedingItem = `:is(span:has(> .bb-thread-title), [data-sidebar-thread-cross-project]):has(+ ${hiddenArrow})`;
    // An open menu alone keeps BB's expanded arrow hidden. Its count stays by the title.
    const activeArrow = `:is(${row}${revealsArrow} ${items} > ${disclosure}, ${row}:has(> ${openActions}) ${items} > ${disclosure}[aria-expanded="false"])`;

    const countLabel = `content: "${count}"; font-size: 0.6875rem; line-height: 0.75rem;
      font-variant-numeric: tabular-nums; font-weight: 400;
      color: var(--muted-foreground); pointer-events: none;
      overflow: hidden; white-space: nowrap; text-overflow: ellipsis;`;
    const centerLabel = "position: absolute; inset-block-start: 50%; transform: translateY(-50%);";
    const titleLabelGap = count < 100 ? "0.25rem" : "0.0625rem";

    // The label starts 1px after BB's 12px icon. The remaining 3px of the button,
    // the 8px row gap and the first 12px of the status slot give it 23px at rest.
    return `${row} > ${status} {
      justify-content: flex-end;
    }
    ${arrow}::before {
      ${countLabel}
      ${centerLabel}
      inset-inline-start: calc(100% - 0.1875rem); max-inline-size: 1.4375rem;
    }
    @media (hover: hover) {
      ${hiddenItems} > ${hiddenArrow}::before {
        content: none;
      }
      ${hiddenItems} > ${precedingItem}::after {
        ${countLabel}
        ${centerLabel}
        inset-inline-start: calc(100% + ${titleLabelGap});
        max-inline-size: calc(1.25rem - ${titleLabelGap});
        letter-spacing: ${count >= 100 ? "-0.08em" : "normal"};
      }
      ${activeArrow} {
        inline-size: auto; min-inline-size: 1.75rem; margin-inline-end: -0.5rem;
        padding-inline-start: 0.25rem; justify-content: flex-start; column-gap: 0.0625rem;
      }
      ${activeArrow}::before {
        position: static; transform: none; order: 1; flex: none;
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
