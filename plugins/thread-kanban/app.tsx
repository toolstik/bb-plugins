import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useRpcKeyedQuery,
  experimental_useRpcMutation,
  experimental_useSidebarThreads,
} from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { columns, contract, normalizeStoredColumn } from "./contract";
import type { Column } from "./contract";
import { reorderColumnCards, useBoardPreferences } from "./preferences";
import "./board.css";

const ALL_PROJECTS = "all";
const NO_PROJECT = "none";
const PINNED = "pinned";
const THREAD_DRAG_TYPE = "application/x-bb-kanban-thread";

type CardPlacement = { threadId: string; placement: "before" | "after" };
type DropTarget = { column: Column; card?: CardPlacement };

const columnIcons: Record<Column, string> = {
  active: "Circle",
  waiting: "Clock",
  done: "CircleCheck",
};

const workingIndicators = new Set<PluginSidebarThread["indicator"]>([
  "runtime",
  "working-draft",
  "plan-mode",
  "workflow",
  "background-agent",
  "background-command",
]);

function projectKey(projectId: string, personalId: string | undefined) {
  return !projectId || projectId === personalId ? NO_PROJECT : `project:${projectId}`;
}

function projectOrder([key, name]: [string, string], [otherKey, otherName]: [string, string]) {
  return Number(key === NO_PROJECT) - Number(otherKey === NO_PROJECT) || name.localeCompare(otherName);
}

function createRow(name?: string) {
  const lanes: Record<Column, PluginSidebarThread[]> = {
    active: [],
    waiting: [],
    done: [],
  };
  return { name, total: 0, lanes };
}

function cardPlacement(event: DragEvent<HTMLElement>, draggedId: string): CardPlacement | undefined {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-kanban-thread-id]") : null;
  const threadId = target?.dataset.kanbanThreadId;
  if (!target || !threadId || threadId === draggedId || !event.currentTarget.contains(target)) return;
  const { top, height } = target.getBoundingClientRect();
  return { threadId, placement: event.clientY < top + height / 2 ? "before" : "after" };
}

function ThreadCard({ thread, project, column, pending, dragging, picked, controlId, dropPlacement, onPick, onCancel, onMove, onDragStart, onDragEnd }: {
  thread: PluginSidebarThread;
  project?: string;
  column: Column;
  pending: boolean;
  dragging: boolean;
  picked: boolean;
  controlId: string;
  dropPlacement?: CardPlacement["placement"];
  onPick: () => void;
  onCancel: () => void;
  onMove: (column: Column, title: HTMLAnchorElement | null) => void;
  onDragStart: (event: DragEvent<HTMLLIElement>) => void;
  onDragEnd: () => void;
}) {
  const title = useRef<HTMLAnchorElement>(null);
  const firstDestination = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (picked) firstDestination.current?.focus();
  }, [picked]);

  function cancel() {
    title.current?.focus();
    onCancel();
  }

  return (
    <li
      className="bb-kanban__card"
      draggable={!pending && !picked}
      data-kanban-thread-id={thread.id}
      data-dragging={dragging || undefined}
      data-picked={picked || undefined}
      data-drop-placement={dropPlacement}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onKeyDown={(event) => {
        if (picked && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }}
    >
      <div className="bb-kanban__card-heading">
        <div className="bb-kanban__card-text">
          <a
            ref={title}
            id={controlId}
            href={thread.href}
            draggable={false}
            title={thread.displayTitle}
            aria-keyshortcuts={pending ? undefined : "Space"}
            aria-description={thread.parentThreadId ? "Child thread" : undefined}
            onKeyDown={(event) => {
              if (event.key !== " " || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.preventDefault();
              event.stopPropagation();
              if (event.repeat || pending) return;
              if (picked) firstDestination.current?.focus();
              else onPick();
            }}
          >
            {thread.displayTitle}
          </a>
          {project && <span className="bb-kanban__project" title={project}>{project}</span>}
        </div>
        {workingIndicators.has(thread.indicator) && (
          <span className="bb-kanban__card-activity">
            <ThreadStatusGlyph indicator={thread.indicator} size="compact" />
          </span>
        )}
        {column !== "done" && (
          <button
            type="button"
            className="bb-kanban__complete"
            aria-label={`Mark ${thread.displayTitle} as done`}
            title="Mark done"
            disabled={pending}
            onClick={() => onMove("done", title.current)}
          >
            <span aria-hidden="true">✓</span>
          </button>
        )}
      </div>
      {picked && (
        <div className="bb-kanban__destinations" role="group" aria-label={`Move ${thread.displayTitle} to`}>
          {columns.filter(({ id }) => id !== column).map(({ id, label }, index) => (
            <button
              key={id}
              ref={index === 0 ? firstDestination : undefined}
              type="button"
              aria-label={`Move to ${label}`}
              onClick={() => onMove(id, title.current)}
            >
              {label}
            </button>
          ))}
          <button type="button" onClick={cancel}>Cancel</button>
        </div>
      )}
    </li>
  );
}

function Board() {
  const boardId = useId();
  const board = useRef<HTMLDivElement>(null);
  const sidebar = experimental_useSidebarThreads();
  const [preferences, updatePreferences] = useBoardPreferences();
  const { selectedProject, groupByProject, showChildren, showPinnedSeparately, hideDone, cardOrder, collapsedRows } = preferences;
  const displayedColumns = hideDone ? columns.filter(({ id }) => id !== "done") : columns;
  const [pickedId, setPickedId] = useState<string>();
  const [draggedId, setDraggedId] = useState<string>();
  const [dropTarget, setDropTarget] = useState<DropTarget>();
  const [moveError, setMoveError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const moveControl = useRef<HTMLAnchorElement | null>(null);

  const threads = useMemo(
    () => sidebar.threads.filter((thread) => !thread.isHidden && !thread.isArchived),
    [sidebar.threads],
  );
  const personalId = sidebar.projects.find(({ isPersonal }) => isPersonal)?.id;
  const projectNames = useMemo(() => {
    const names = new Map<string, string>(
      sidebar.projects.filter(({ isPersonal }) => !isPersonal).map(({ id, name }) => [projectKey(id, personalId), name]),
    );
    for (const { projectId } of threads) {
      const key = projectKey(projectId, personalId);
      if (!names.has(key)) names.set(key, key === NO_PROJECT ? "No project" : projectId);
    }
    if (selectedProject === NO_PROJECT) names.set(NO_PROJECT, "No project");
    return new Map([...names].sort(projectOrder));
  }, [sidebar.projects, personalId, threads, selectedProject]);
  const project = projectNames.has(selectedProject) ? selectedProject : ALL_PROJECTS;
  const rowKey = useCallback((thread: PluginSidebarThread) => {
    if (showPinnedSeparately && thread.isPinned) return PINNED;
    return groupByProject ? projectKey(thread.projectId, personalId) : ALL_PROJECTS;
  }, [showPinnedSeparately, groupByProject, personalId]);
  const visibleThreads = useMemo(() => threads.filter((thread) => (
    (showChildren || !thread.parentThreadId) &&
    (project === ALL_PROJECTS || projectKey(thread.projectId, personalId) === project)
  )), [threads, showChildren, project, personalId]);
  const keys = useMemo(() => visibleThreads.map(({ id }) => id), [visibleThreads]);
  const query = experimental_useRpcKeyedQuery({ contract, method: "cardColumns", keys });
  const { mutate, pendingInputs } = experimental_useRpcMutation({
    contract,
    method: "move",
    optimistic: ({ threadId, column }, cache) => {
      cache.updateKey("cardColumns", threadId, () => column);
    },
  });
  const pendingIds = new Set(pendingInputs.map(({ threadId }) => threadId));
  const assignments = useMemo(() => query.data && Object.fromEntries(
    Object.entries(query.data).map(([threadId, column]) => [threadId, normalizeStoredColumn(column)]),
  ), [query.data]);
  const { rows, counts, total: displayedTotal } = useMemo(() => {
    const grouped = new Map<string, ReturnType<typeof createRow>>();
    const counts: Record<Column, number> = { active: 0, waiting: 0, done: 0 };
    let total = 0;
    if (!groupByProject) grouped.set(ALL_PROJECTS, createRow());
    for (const thread of visibleThreads) {
      const column = assignments?.[thread.id];
      if (hideDone && (column === undefined || column === "done")) continue;
      total++;
      const key = rowKey(thread);
      let row = grouped.get(key);
      if (!row) {
        row = createRow(key === PINNED ? "Pinned" : projectNames.get(key));
        grouped.set(key, row);
      }
      row.total++;
      if (column !== undefined) {
        row.lanes[column].push(thread);
        counts[column]++;
      }
    }
    for (const { id } of columns) {
      const order = cardOrder[id];
      if (!order?.length) continue;
      const ranks = new Map(order.map((threadId, index) => [threadId, index]));
      for (const row of grouped.values()) {
        row.lanes[id].sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length));
      }
    }
    const hasPinnedRow = grouped.has(PINNED);
    const orderedKeys = groupByProject ? [PINNED, ...projectNames.keys()] : [PINNED, ALL_PROJECTS];
    const rows = orderedKeys.flatMap((key) => {
      const row = grouped.get(key);
      if (!row) return [];
      if (key === ALL_PROJECTS && hasPinnedRow) return row.total > 0 ? [{ key, ...row, name: "Other threads" }] : [];
      return [{ key, ...row }];
    });
    return { rows, counts, total };
  }, [visibleThreads, assignments, groupByProject, hideDone, rowKey, projectNames, cardOrder]);
  const hasSwimlanes = groupByProject || rows.some(({ key }) => key === PINNED);
  const loadingThreads = sidebar.status === "loading" && threads.length === 0;
  const hasUnplacedThreads = visibleThreads.some(({ id }) => assignments?.[id] === undefined);
  const loadingColumns = hasUnplacedThreads && !query.error;
  const draggedThread = draggedId ? visibleThreads.find(({ id }) => id === draggedId) : undefined;
  const draggedColumn = draggedThread ? assignments?.[draggedThread.id] : undefined;
  const draggedRow = draggedThread ? rowKey(draggedThread) : undefined;

  // A move mounts the title in another cell, including when a failed write rolls back.
  useLayoutEffect(() => {
    const previous = moveControl.current;
    if (!previous || previous.isConnected) return;
    const { ownerDocument } = previous;
    const replacement = ownerDocument.getElementById(previous.id);
    if (ownerDocument.activeElement === ownerDocument.body || ownerDocument.activeElement === board.current) {
      if (replacement instanceof HTMLAnchorElement) {
        replacement.focus();
        moveControl.current = replacement;
      } else {
        board.current?.focus();
      }
      return;
    }
    moveControl.current = null;
  }, [rows]);

  async function moveThread(thread: PluginSidebarThread, column: Column, title?: HTMLAnchorElement | null) {
    const currentColumn = assignments?.[thread.id];
    if (currentColumn === undefined || currentColumn === column || pendingIds.has(thread.id)) return;
    if (title) {
      title.focus();
      moveControl.current = title;
    }
    setPickedId(undefined);
    setMoveError("");
    setAnnouncement("");
    try {
      const result = await mutate({ threadId: thread.id, column });
      const label = columns.find(({ id }) => id === result.column)?.label;
      setAnnouncement(`${thread.displayTitle} moved to ${label}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setMoveError(`Could not move ${thread.displayTitle}. ${message}`);
    }
  }

  function endDrag() {
    setDraggedId(undefined);
    setDropTarget(undefined);
  }

  function resetMoveSelection() {
    setPickedId(undefined);
    moveControl.current = null;
    endDrag();
  }

  return (
    <section className="bb-kanban" aria-label="Thread Kanban">
      <div className="bb-kanban__toolbar" role="group" aria-label="Board filters">
        <label className="bb-kanban__filter">
          <span>Project</span>
          <select value={project} onChange={(event) => {
            resetMoveSelection();
            updatePreferences({ selectedProject: event.target.value });
          }}>
            <option value={ALL_PROJECTS}>All projects</option>
            {[...projectNames].map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        <label className="bb-kanban__filter">
          <span>Group by</span>
          <select value={groupByProject ? "project" : "none"} onChange={(event) => {
            resetMoveSelection();
            updatePreferences({ groupByProject: event.target.value === "project" });
          }}>
            <option value="none">None</option>
            <option value="project">Project</option>
          </select>
        </label>
        <label className="bb-kanban__switch">
          <input type="checkbox" role="switch" checked={showChildren} onChange={(event) => {
            resetMoveSelection();
            updatePreferences({ showChildren: event.target.checked });
          }} />
          <span className="bb-kanban__switch-track" aria-hidden="true" />
          <span>Show child threads</span>
        </label>
        <label className="bb-kanban__switch">
          <input type="checkbox" role="switch" checked={showPinnedSeparately} onChange={(event) => {
            resetMoveSelection();
            updatePreferences({ showPinnedSeparately: event.target.checked });
          }} />
          <span className="bb-kanban__switch-track" aria-hidden="true" />
          <span>Show pinned separately</span>
        </label>
        <label className="bb-kanban__switch">
          <input type="checkbox" role="switch" checked={hideDone} onChange={(event) => {
            resetMoveSelection();
            updatePreferences({ hideDone: event.target.checked });
          }} />
          <span className="bb-kanban__switch-track" aria-hidden="true" />
          <span>Hide Done</span>
        </label>
        {sidebar.status === "ready" && (!hideDone || !loadingColumns) && (
          <span className="bb-kanban__total">{displayedTotal} {displayedTotal === 1 ? "thread" : "threads"}</span>
        )}
      </div>
      <div className="bb-kanban__sr-only" role="status">{announcement}</div>
      {sidebar.status === "error" && <p className="bb-kanban__error" role="alert">Could not load active threads.</p>}
      {query.error && (
        <div className="bb-kanban__error">
          <span role="alert">Could not load columns. {query.error.message}</span>
          <button type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>Retry</button>
        </div>
      )}
      {moveError && (
        <div className="bb-kanban__error">
          <span role="alert">{moveError}</span>
          <button type="button" aria-label="Dismiss move error" onClick={() => setMoveError("")}>Dismiss</button>
        </div>
      )}
      {(loadingThreads || loadingColumns) && (
        <p className="bb-kanban__notice" role="status">{loadingThreads ? "Loading threads..." : "Loading columns..."}</p>
      )}
      {sidebar.status === "ready" && displayedTotal === 0 && (!hideDone || !hasUnplacedThreads) && (
        <p className="bb-kanban__notice" role="status">
          {hideDone || !showChildren ? "No threads match these filters." : project === ALL_PROJECTS ? "No active threads." : "No active threads in this project."}
        </p>
      )}
      <div
        ref={board}
        className="bb-kanban__board"
        data-grouped={hasSwimlanes || undefined}
        data-hide-done={hideDone || undefined}
        role="region"
        aria-label="Kanban columns"
        aria-busy={loadingThreads || loadingColumns}
        tabIndex={0}
      >
        <div className="bb-kanban__matrix">
          <div className="bb-kanban__columns">
            {displayedColumns.map(({ id, label }) => (
              <header key={id} className="bb-kanban__column-heading" data-column={id}>
                <Icon name={columnIcons[id]} className="bb-kanban__lane-icon" aria-hidden="true" />
                <h2 id={`${boardId}-${id}`}>{label}</h2>
                {!loadingThreads && !hasUnplacedThreads && <span className="bb-kanban__count">{counts[id]}</span>}
              </header>
            ))}
          </div>
          {rows.map(({ key, name, total, lanes }) => {
            const rowId = `${boardId}-${key}`;
            const countId = `${rowId}-count`;
            const collapsed = Boolean(name && collapsedRows.includes(key));
            return (
              <section key={key} className="bb-kanban__row" aria-labelledby={name ? rowId : undefined} data-collapsed={collapsed || undefined}>
                {name && (
                  <header className="bb-kanban__row-heading">
                    <h3 className="bb-kanban__row-title">
                      <button
                        type="button"
                        className="bb-kanban__row-toggle"
                        aria-labelledby={rowId}
                        aria-describedby={countId}
                        aria-expanded={!collapsed}
                        aria-controls={displayedColumns.map(({ id }) => `${rowId}-${id}-cell`).join(" ")}
                        onClick={() => {
                          resetMoveSelection();
                          updatePreferences((current) => ({
                            collapsedRows: current.collapsedRows.includes(key)
                              ? current.collapsedRows.filter((row) => row !== key)
                              : [...current.collapsedRows, key],
                          }));
                        }}
                      >
                        <span className="bb-kanban__row-label">
                          <span className="bb-kanban__row-chevron" aria-hidden="true" />
                          <span className="bb-kanban__row-name" id={rowId} title={name}>{name}</span>
                          <span className="bb-kanban__count" aria-hidden="true">{total}</span>
                          <span className="bb-kanban__sr-only" id={countId}>{`${total} ${total === 1 ? "thread" : "threads"}`}</span>
                        </span>
                      </button>
                    </h3>
                  </header>
                )}
                {displayedColumns.map(({ id }) => {
                  const cellId = `${rowId}-${id}-cell`;
                  if (collapsed) return <section key={id} id={cellId} hidden />;
                  const lane = lanes[id];
                  const canDrop = draggedColumn !== undefined && draggedRow === key && (!hideDone || draggedColumn !== "done");
                  const reorder = draggedColumn === id;
                  const hovered = canDrop && dropTarget?.column === id ? dropTarget : undefined;
                  const columnId = `${boardId}-${id}`;
                  return (
                    <section
                      key={id}
                      id={cellId}
                      className="bb-kanban__lane"
                      aria-labelledby={name ? `${rowId} ${columnId}` : columnId}
                      data-column={id}
                      data-drop-target={(hovered && !reorder) || undefined}
                      onDragOver={(event) => {
                        if (!canDrop || !draggedThread || !event.dataTransfer.types.includes(THREAD_DRAG_TYPE)) return;
                        const card = reorder ? cardPlacement(event, draggedThread.id) : undefined;
                        if (reorder && !card) {
                          setDropTarget((current) => current?.column === id ? undefined : current);
                          return;
                        }
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        setDropTarget((current) => (
                          current?.column === id &&
                          current.card?.threadId === card?.threadId &&
                          current.card?.placement === card?.placement
                            ? current
                            : { column: id, card }
                        ));
                      }}
                      onDragLeave={(event) => {
                        if (draggedRow === key && (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))) {
                          setDropTarget((current) => current?.column === id ? undefined : current);
                        }
                      }}
                      onDrop={(event) => {
                        if (!canDrop || !draggedThread || event.dataTransfer.getData(THREAD_DRAG_TYPE) !== draggedThread.id) return;
                        const card = reorder ? cardPlacement(event, draggedThread.id) : undefined;
                        if (reorder && !card) return;
                        event.preventDefault();
                        endDrag();
                        if (card) {
                          const visibleIds = lane.map(({ id }) => id);
                          updatePreferences((current) => ({
                            cardOrder: reorderColumnCards(current.cardOrder, id, visibleIds, draggedThread.id, card.threadId, card.placement),
                          }));
                        } else {
                          void moveThread(draggedThread, id);
                        }
                      }}
                    >
                      {lane.length > 0 ? (
                        <ul className="bb-kanban__cards">
                          {lane.map((thread) => (
                            <ThreadCard
                              key={thread.id}
                              thread={thread}
                              project={project === ALL_PROJECTS && (!groupByProject || key === PINNED) ? projectNames.get(projectKey(thread.projectId, personalId)) : undefined}
                              column={id}
                              pending={pendingIds.has(thread.id)}
                              dragging={draggedId === thread.id}
                              picked={pickedId === thread.id}
                              controlId={`${boardId}-${thread.id}-title`}
                              dropPlacement={hovered?.card?.threadId === thread.id ? hovered.card.placement : undefined}
                              onPick={() => setPickedId(thread.id)}
                              onCancel={() => setPickedId(undefined)}
                              onMove={(column, title) => void moveThread(thread, column, title)}
                              onDragStart={(event) => {
                                event.dataTransfer.effectAllowed = "move";
                                event.dataTransfer.setData(THREAD_DRAG_TYPE, thread.id);
                                setPickedId(undefined);
                                setDraggedId(thread.id);
                              }}
                              onDragEnd={endDrag}
                            />
                          ))}
                        </ul>
                      ) : !hasSwimlanes && !hasUnplacedThreads && total > 0 && (
                        <p className="bb-kanban__lane-empty">No threads</p>
                      )}
                    </section>
                  );
                })}
              </section>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "board", title: "Thread Kanban", icon: "thread-kanban/board", path: "board", component: Board });
});
