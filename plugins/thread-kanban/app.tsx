import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_useRpcKeyedQuery,
  experimental_useRpcMutation,
  experimental_useSidebarThreads,
} from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { columns, contract } from "./contract";
import type { Column } from "./contract";
import "./board.css";

const ALL_PROJECTS = "all";
const NO_PROJECT = "none";
const THREAD_DRAG_TYPE = "application/x-bb-kanban-thread";

const columnIcons: Record<Column, string> = {
  backlog: "CircleDashed",
  "in-progress": "CircleDot",
  blocked: "CircleAlert",
  done: "CircleCheck",
};

function projectKey(projectId: string, personalId: string | undefined) {
  return !projectId || projectId === personalId ? NO_PROJECT : `project:${projectId}`;
}

function projectOrder([key, name]: [string, string], [otherKey, otherName]: [string, string]) {
  return Number(key === NO_PROJECT) - Number(otherKey === NO_PROJECT) || name.localeCompare(otherName);
}

function createRow(name?: string) {
  const lanes: Record<Column, PluginSidebarThread[]> = {
    backlog: [],
    "in-progress": [],
    blocked: [],
    done: [],
  };
  return { name, total: 0, lanes };
}

function ThreadCard({ thread, project, column, pending, dragging, picked, controlId, onPick, onCancel, onMove, onDragStart, onDragEnd }: {
  thread: PluginSidebarThread;
  project?: string;
  column: Column;
  pending: boolean;
  dragging: boolean;
  picked: boolean;
  controlId: string;
  onPick: () => void;
  onCancel: () => void;
  onMove: (column: Column, grip: HTMLButtonElement | null) => void;
  onDragStart: (event: DragEvent<HTMLLIElement>) => void;
  onDragEnd: () => void;
}) {
  const grip = useRef<HTMLButtonElement>(null);
  const firstDestination = useRef<HTMLButtonElement>(null);
  const destinationId = `${controlId}-destinations`;

  useLayoutEffect(() => {
    if (picked) firstDestination.current?.focus();
  }, [picked]);

  function cancel() {
    grip.current?.focus();
    onCancel();
  }

  return (
    <li
      className="bb-kanban__card"
      draggable={!pending && !picked}
      data-dragging={dragging || undefined}
      data-picked={picked || undefined}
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
        {thread.parentThreadId && (
          <span className="bb-kanban__child" role="img" aria-label="Child thread" title="Child thread">
            <Icon name="CornerDownRight" aria-hidden="true" />
          </span>
        )}
        <div className="bb-kanban__card-text">
          <a href={thread.href} draggable={false} title={thread.displayTitle}>{thread.displayTitle}</a>
          {project && <span className="bb-kanban__project" title={project}>{project}</span>}
        </div>
        <button
          ref={grip}
          id={controlId}
          type="button"
          className="bb-kanban__grip"
          aria-label={`Move ${thread.displayTitle}`}
          aria-expanded={picked}
          aria-controls={picked ? destinationId : undefined}
          aria-disabled={pending || undefined}
          title={pending ? "Moving..." : "Move thread"}
          onClick={() => {
            if (picked) cancel();
            else if (!pending) onPick();
          }}
        >
          <Icon name="GripVertical" aria-hidden="true" />
        </button>
      </div>
      {picked && (
        <div id={destinationId} className="bb-kanban__destinations" role="group" aria-label={`Move ${thread.displayTitle} to`}>
          {columns.filter(({ id }) => id !== column).map(({ id, label }, index) => (
            <button
              key={id}
              ref={index === 0 ? firstDestination : undefined}
              type="button"
              aria-label={`Move to ${label}`}
              onClick={() => onMove(id, grip.current)}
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
  const [selectedProject, setSelectedProject] = useState(ALL_PROJECTS);
  const [groupByProject, setGroupByProject] = useState(false);
  const [showChildren, setShowChildren] = useState(true);
  const [pickedId, setPickedId] = useState<string>();
  const [draggedId, setDraggedId] = useState<string>();
  const [dropColumn, setDropColumn] = useState<Column>();
  const [moveError, setMoveError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const moveControl = useRef<HTMLButtonElement | null>(null);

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
  const visibleThreads = useMemo(() => threads.filter((thread) => (
    (showChildren || !thread.parentThreadId) &&
    (project === ALL_PROJECTS || projectKey(thread.projectId, personalId) === project)
  )), [threads, showChildren, project, personalId]);
  const keys = useMemo(() => visibleThreads.map(({ id }) => id), [visibleThreads]);
  const query = experimental_useRpcKeyedQuery({ contract, method: "columns", keys });
  const { mutate, pendingInputs } = experimental_useRpcMutation({
    contract,
    method: "move",
    optimistic: ({ threadId, column }, cache) => {
      cache.updateKey("columns", threadId, () => column);
    },
  });
  const pendingIds = new Set(pendingInputs.map(({ threadId }) => threadId));
  const assignments = query.data;
  const { rows, counts } = useMemo(() => {
    const grouped = new Map<string, ReturnType<typeof createRow>>();
    const counts: Record<Column, number> = { backlog: 0, "in-progress": 0, blocked: 0, done: 0 };
    if (!groupByProject) grouped.set(ALL_PROJECTS, createRow());
    for (const thread of visibleThreads) {
      const key = groupByProject ? projectKey(thread.projectId, personalId) : ALL_PROJECTS;
      let row = grouped.get(key);
      if (!row) {
        row = createRow(projectNames.get(key));
        grouped.set(key, row);
      }
      row.total++;
      const column = assignments?.[thread.id];
      if (column !== undefined) {
        row.lanes[column].push(thread);
        counts[column]++;
      }
    }
    const rows = groupByProject
      ? [...projectNames.keys()].flatMap((key) => {
        const row = grouped.get(key);
        return row ? [{ key, ...row }] : [];
      })
      : [...grouped].map(([key, row]) => ({ key, ...row }));
    return { rows, counts };
  }, [visibleThreads, assignments, groupByProject, personalId, projectNames]);
  const loadingThreads = sidebar.status === "loading" && threads.length === 0;
  const hasUnplacedThreads = visibleThreads.some(({ id }) => assignments?.[id] === undefined);
  const loadingColumns = hasUnplacedThreads && !query.error;
  const draggedThread = draggedId ? visibleThreads.find(({ id }) => id === draggedId) : undefined;
  const draggedColumn = draggedThread ? assignments?.[draggedThread.id] : undefined;
  const draggedRow = groupByProject && draggedThread ? projectKey(draggedThread.projectId, personalId) : ALL_PROJECTS;

  // A move mounts the grip in another cell, including when a failed write rolls back.
  useLayoutEffect(() => {
    const previous = moveControl.current;
    if (!previous || previous.isConnected) return;
    const { ownerDocument } = previous;
    const replacement = ownerDocument.getElementById(previous.id);
    if (ownerDocument.activeElement === ownerDocument.body) {
      if (replacement instanceof HTMLButtonElement) {
        replacement.focus();
        moveControl.current = replacement;
        return;
      }
      board.current?.focus();
    }
    moveControl.current = null;
  }, [rows]);

  async function moveThread(thread: PluginSidebarThread, column: Column, grip?: HTMLButtonElement | null) {
    const currentColumn = assignments?.[thread.id];
    if (currentColumn === undefined || currentColumn === column || pendingIds.has(thread.id)) return;
    if (grip) {
      grip.focus();
      moveControl.current = grip;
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
    setDropColumn(undefined);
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
            setSelectedProject(event.target.value);
          }}>
            <option value={ALL_PROJECTS}>All projects</option>
            {[...projectNames].map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        <label className="bb-kanban__filter">
          <span>Group by</span>
          <select value={groupByProject ? "project" : "none"} onChange={(event) => {
            resetMoveSelection();
            setGroupByProject(event.target.value === "project");
          }}>
            <option value="none">None</option>
            <option value="project">Project</option>
          </select>
        </label>
        <label className="bb-kanban__switch">
          <input type="checkbox" role="switch" checked={showChildren} onChange={(event) => {
            resetMoveSelection();
            setShowChildren(event.target.checked);
          }} />
          <span className="bb-kanban__switch-track" aria-hidden="true" />
          <span>Show child threads</span>
        </label>
        {!loadingThreads && sidebar.status === "ready" && (
          <span className="bb-kanban__total">{visibleThreads.length} {visibleThreads.length === 1 ? "thread" : "threads"}</span>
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
      {sidebar.status === "ready" && visibleThreads.length === 0 && (
        <p className="bb-kanban__notice" role="status">
          {!showChildren ? "No active threads match these filters." : project === ALL_PROJECTS ? "No active threads." : "No active threads in this project."}
        </p>
      )}
      <div
        ref={board}
        className="bb-kanban__board"
        data-grouped={groupByProject || undefined}
        role="region"
        aria-label="Kanban columns"
        aria-busy={loadingThreads || loadingColumns}
        tabIndex={0}
      >
        <div className="bb-kanban__matrix">
          <div className="bb-kanban__columns">
            {columns.map(({ id, label }) => (
              <header key={id} className="bb-kanban__column-heading" data-column={id}>
                <Icon name={columnIcons[id]} className="bb-kanban__lane-icon" aria-hidden="true" />
                <h2 id={`${boardId}-${id}`}>{label}</h2>
                {!loadingThreads && !hasUnplacedThreads && <span className="bb-kanban__count">{counts[id]}</span>}
              </header>
            ))}
          </div>
          {rows.map(({ key, name, total, lanes }) => {
            const rowId = `${boardId}-${key}`;
            return (
              <section key={key} className="bb-kanban__row" aria-labelledby={name ? rowId : undefined}>
                {name && (
                  <header className="bb-kanban__row-heading">
                    <div className="bb-kanban__row-label">
                      <h3 id={rowId} title={name}>{name}</h3>
                      <span className="bb-kanban__count">{total}</span>
                    </div>
                  </header>
                )}
                {columns.map(({ id }) => {
                  const lane = lanes[id];
                  const canDrop = draggedColumn !== undefined && draggedColumn !== id && draggedRow === key;
                  const columnId = `${boardId}-${id}`;
                  return (
                    <section
                      key={id}
                      className="bb-kanban__lane"
                      aria-labelledby={name ? `${rowId} ${columnId}` : columnId}
                      data-column={id}
                      data-drop-target={(canDrop && dropColumn === id) || undefined}
                      onDragOver={(event) => {
                        if (!canDrop || !event.dataTransfer.types.includes(THREAD_DRAG_TYPE)) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        setDropColumn(id);
                      }}
                      onDragLeave={(event) => {
                        if (draggedRow === key && (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))) {
                          setDropColumn((target) => target === id ? undefined : target);
                        }
                      }}
                      onDrop={(event) => {
                        if (!canDrop || !draggedThread || event.dataTransfer.getData(THREAD_DRAG_TYPE) !== draggedThread.id) return;
                        event.preventDefault();
                        endDrag();
                        void moveThread(draggedThread, id);
                      }}
                    >
                      {lane.length > 0 ? (
                        <ul className="bb-kanban__cards">
                          {lane.map((thread) => (
                            <ThreadCard
                              key={thread.id}
                              thread={thread}
                              project={!groupByProject && project === ALL_PROJECTS ? projectNames.get(projectKey(thread.projectId, personalId)) : undefined}
                              column={id}
                              pending={pendingIds.has(thread.id)}
                              dragging={draggedId === thread.id}
                              picked={pickedId === thread.id}
                              controlId={`${boardId}-${thread.id}-move`}
                              onPick={() => setPickedId(thread.id)}
                              onCancel={() => setPickedId(undefined)}
                              onMove={(column, grip) => void moveThread(thread, column, grip)}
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
                      ) : !groupByProject && !hasUnplacedThreads && total > 0 && (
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
  app.slots.navPanel({ id: "board", title: "Thread Kanban", icon: "Columns", path: "board", component: Board });
});
