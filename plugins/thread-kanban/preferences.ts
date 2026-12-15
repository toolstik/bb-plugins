import { useCallback, useMemo, useSyncExternalStore } from "react";
import { experimental_usePluginId } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { threadIdSchema, type Column } from "./contract";

type CardOrder = Partial<Record<Column, string[]>>;
const projectKeySchema = z.string().regex(/^(?:all|none|project:\S+)$/).max(160);
const storedRankList = z.array(threadIdSchema).optional().catch(undefined);
const storedCardOrder = z.object({
  active: storedRankList,
  waiting: storedRankList,
  done: storedRankList,
  backlog: storedRankList,
  "in-progress": storedRankList,
  blocked: storedRankList,
}).transform(({ active, waiting, done, backlog, "in-progress": inProgress, blocked }): CardOrder => {
  const activeOrder = [...new Set([...(active ?? []), ...(backlog ?? []), ...(inProgress ?? [])])];
  const waitingOrder = [...new Set([...(waiting ?? []), ...(blocked ?? [])])];
  const order: CardOrder = {};
  if (activeOrder.length) order.active = activeOrder;
  if (waitingOrder.length) order.waiting = waitingOrder;
  if (done?.length) order.done = [...new Set(done)];
  return order;
});
const preferencesSchema = z.object({
  selectedProject: projectKeySchema.catch("all"),
  groupByProject: z.boolean().catch(false),
  showChildren: z.boolean().catch(true),
  showPinnedSeparately: z.boolean().catch(false),
  hideDone: z.boolean().catch(false),
  cardOrder: storedCardOrder.catch({}),
  collapsedRows: z.array(z.union([projectKeySchema, z.literal("pinned")])).catch([]),
});

export type BoardPreferences = z.infer<typeof preferencesSchema>;
type PreferencesPatch = Partial<BoardPreferences> | ((current: BoardPreferences) => Partial<BoardPreferences>);

const defaults = preferencesSchema.parse({});
const preferenceEvent = "bb:thread-kanban:preferences-updated";
const temporaryValues = new Map<string, string>();

function readStoredValue(key: string) {
  try {
    return temporaryValues.get(key) ?? window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parsePreferences(value: string | null): BoardPreferences {
  if (value === null) return defaults;
  try {
    const parsed = preferencesSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : defaults;
  } catch {
    return defaults;
  }
}

export function useBoardPreferences() {
  const pluginId = experimental_usePluginId();
  const key = `bb:plugin:${pluginId}:board-preferences`;
  const subscribe = useCallback((notify: () => void) => {
    function onStorage(event: StorageEvent) {
      if (event.key === key || event.key === null) notify();
    }
    function onLocalChange(event: Event) {
      if ((event as CustomEvent<string>).detail === key) notify();
    }
    window.addEventListener("storage", onStorage);
    window.addEventListener(preferenceEvent, onLocalChange);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(preferenceEvent, onLocalChange);
    };
  }, [key]);
  const read = useCallback(() => readStoredValue(key), [key]);
  const raw = useSyncExternalStore(subscribe, read, () => null);
  const preferences = useMemo(() => parsePreferences(raw), [raw]);
  const updatePreferences = useCallback((patch: PreferencesPatch) => {
    const current = parsePreferences(read());
    const next = JSON.stringify({ ...current, ...(typeof patch === "function" ? patch(current) : patch) });
    try {
      window.localStorage.setItem(key, next);
      temporaryValues.delete(key);
    } catch {
      temporaryValues.set(key, next);
    }
    window.dispatchEvent(new CustomEvent(preferenceEvent, { detail: key }));
  }, [key, read]);

  return [preferences, updatePreferences] as const;
}

export function reorderColumnCards(
  cardOrder: CardOrder,
  column: Column,
  visibleIds: readonly string[],
  movedId: string,
  targetId: string,
  placement: "before" | "after",
): CardOrder {
  const from = visibleIds.indexOf(movedId);
  const target = visibleIds.indexOf(targetId);
  if (from < 0 || target < 0 || movedId === targetId) return cardOrder;

  const to = target + Number(placement === "after") - Number(from < target);
  if (from === to) return cardOrder;

  const reordered = [...visibleIds];
  reordered.splice(from, 1);
  reordered.splice(to, 0, movedId);

  // Fill the same order slots so filtered cards and other rows retain their positions.
  const knownIds = new Set([...(cardOrder[column] ?? []), ...visibleIds]);
  const visible = new Set(visibleIds);
  let visibleIndex = 0;
  const order = Array.from(knownIds, (id) => visible.has(id) ? reordered[visibleIndex++] : id);
  return { ...cardOrder, [column]: order };
}
