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

function ThreadCard({ thread, project, column, pending, dragging, selectId, onMove, onDragStart, onDragEnd }: {
  thread: PluginSidebarThread;
  project?: string;
  column: Column;
  pending: boolean;
  dragging: boolean;
  selectId: string;
  onMove: (column: Column, select: HTMLSelectElement) => void;
  onDragStart: (event: DragEvent<HTMLLIElement>) => void;
  onDragEnd: () => void;
}) {
  return (
    <li
      className="bb-kanban__card"
      draggable={!pending}
      data-dragging={dragging || undefined}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
    >
      <div className="bb-kanban__card-heading">
        {thread.parentThreadId && (
          <span className="bb-kanban__child" role="img" aria-label="Child thread" title="Child thread">
            <Icon name="CornerDownRight" aria-hidden="true" />
          </span>
        )}
        <a href={thread.href} draggable={false} title={thread.displayTitle}>{thread.displayTitle}</a>
        <Icon name="GripVertical" className="bb-kanban__grip" aria-hidden="true" />
      </div>
      <div className="bb-kanban__card-controls">
        {project && <span className="bb-kanban__project" title={project}>{project}</span>}
        <select
          id={selectId}
          className="bb-kanban__move"
          aria-label={`Move ${thread.displayTitle}`}
          aria-disabled={pending || undefined}
          value=""
          onChange={(event) => {
            const destination = columns.find(({ id }) => id === event.currentTarget.value);
            if (destination) onMove(destination.id, event.currentTarget);
          }}
        >
          <option value="" disabled>{pending ? "Moving..." : "Move"}</option>
          {columns.filter(({ id }) => id !== column).map(({ id, label }) => (
            <option key={id} value={id} disabled={pending}>{label}</option>
          ))}
        </select>
      </div>
    </li>
  );
}

function Board() {
  const boardId = useId();
  const sidebar = experimental_useSidebarThreads();
  const threads = useMemo(
    () => sidebar.threads.filter((thread) => !thread.isHidden && !thread.isArchived),
    [sidebar.threads],
  );
  const keys = useMemo(() => threads.map(({ id }) => id), [threads]);
  const query = experimental_useRpcKeyedQuery({ contract, method: "columns", keys });
  const { mutate, pendingInputs } = experimental_useRpcMutation({
    contract,
    method: "move",
    optimistic: ({ threadId, column }, cache) => {
      cache.updateKey("columns", threadId, () => column);
    },
  });
  const pendingIds = new Set(pendingInputs.map(({ threadId }) => threadId));
  const [selectedProject, setSelectedProject] = useState(ALL_PROJECTS);
  const [draggedId, setDraggedId] = useState<string>();
  const [dropColumn, setDropColumn] = useState<Column>();
  const [moveError, setMoveError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const moveControl = useRef<HTMLSelectElement | null>(null);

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
    return names;
  }, [sidebar.projects, personalId, threads, selectedProject]);
  const project = projectNames.has(selectedProject) ? selectedProject : ALL_PROJECTS;
  const visibleThreads = useMemo(
    () => project === ALL_PROJECTS ? threads : threads.filter((thread) => projectKey(thread.projectId, personalId) === project),
    [threads, project, personalId],
  );
  const assignments = query.data;
  const laneThreads = useMemo(() => {
    const lanes: Record<Column, PluginSidebarThread[]> = {
      backlog: [],
      "in-progress": [],
      blocked: [],
      done: [],
    };
    for (const thread of visibleThreads) {
      const column = assignments?.[thread.id];
      if (column !== undefined) lanes[column].push(thread);
    }
    return lanes;
  }, [visibleThreads, assignments]);
  const loadingThreads = sidebar.status === "loading" && threads.length === 0;
  const hasUnplacedThreads = visibleThreads.some(({ id }) => assignments?.[id] === undefined);
  const loadingColumns = hasUnplacedThreads && !query.error;
  const draggedColumn = draggedId ? assignments?.[draggedId] : undefined;

  // A move mounts the select in another lane. Restore focus after moves and rollbacks.
  useLayoutEffect(() => {
    const previous = moveControl.current;
    if (!previous || previous.isConnected) return;
    const replacement = previous.ownerDocument.getElementById(previous.id);
    if (replacement instanceof HTMLSelectElement && previous.ownerDocument.activeElement === previous.ownerDocument.body) {
      replacement.focus();
      moveControl.current = replacement;
    } else {
      moveControl.current = null;
    }
  }, [laneThreads]);

  async function moveThread(thread: PluginSidebarThread, column: Column, select?: HTMLSelectElement) {
    const currentColumn = assignments?.[thread.id];
    if (currentColumn === undefined || currentColumn === column || pendingIds.has(thread.id)) return;
    moveControl.current = select?.ownerDocument.activeElement === select ? select ?? null : null;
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

  return (
    <section className="bb-kanban" aria-label="Thread Kanban">
      <div className="bb-kanban__toolbar">
        <label className="bb-kanban__filter">
          <span>Project</span>
          <select value={project} onChange={(event) => setSelectedProject(event.target.value)}>
            <option value={ALL_PROJECTS}>All projects</option>
            {[...projectNames].filter(([key]) => key !== NO_PROJECT).sort((a, b) => a[1].localeCompare(b[1])).map(([key, name]) => (
              <option key={key} value={key}>{name}</option>
            ))}
            {projectNames.has(NO_PROJECT) && <option value={NO_PROJECT}>No project</option>}
          </select>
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
          {project === ALL_PROJECTS ? "No active threads." : "No active threads in this project."}
        </p>
      )}
      <div className="bb-kanban__board" role="region" aria-label="Kanban columns" aria-busy={loadingThreads || loadingColumns} tabIndex={0}>
        {columns.map(({ id, label }) => {
          const lane = laneThreads[id];
          const titleId = `${boardId}-${id}`;
          return (
            <section
              key={id}
              className="bb-kanban__lane"
              aria-labelledby={titleId}
              data-column={id}
              data-drop-target={dropColumn === id || undefined}
              onDragOver={(event) => {
                if (!draggedColumn || draggedColumn === id || !event.dataTransfer.types.includes(THREAD_DRAG_TYPE)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDropColumn(id);
              }}
              onDragLeave={(event) => {
                if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                  setDropColumn((target) => target === id ? undefined : target);
                }
              }}
              onDrop={(event) => {
                const threadId = event.dataTransfer.getData(THREAD_DRAG_TYPE);
                if (!draggedId || threadId !== draggedId) return;
                event.preventDefault();
                endDrag();
                const thread = visibleThreads.find(({ id }) => id === threadId);
                if (thread) void moveThread(thread, id);
              }}
            >
              <header className="bb-kanban__lane-heading">
                <Icon name={columnIcons[id]} className="bb-kanban__lane-icon" aria-hidden="true" />
                <h2 id={titleId}>{label}</h2>
                {!loadingThreads && !hasUnplacedThreads && <span className="bb-kanban__count">{lane.length}</span>}
              </header>
              <div className="bb-kanban__lane-body">
                {lane.length > 0 ? (
                  <ul className="bb-kanban__cards">
                    {lane.map((thread) => (
                      <ThreadCard
                        key={thread.id}
                        thread={thread}
                        project={project === ALL_PROJECTS ? projectNames.get(projectKey(thread.projectId, personalId)) : undefined}
                        column={id}
                        pending={pendingIds.has(thread.id)}
                        dragging={draggedId === thread.id}
                        selectId={`${boardId}-${thread.id}-move`}
                        onMove={(column, select) => void moveThread(thread, column, select)}
                        onDragStart={(event) => {
                          event.dataTransfer.effectAllowed = "move";
                          event.dataTransfer.setData(THREAD_DRAG_TYPE, thread.id);
                          setDraggedId(thread.id);
                        }}
                        onDragEnd={endDrag}
                      />
                    ))}
                  </ul>
                ) : !hasUnplacedThreads && visibleThreads.length > 0 && (
                  <p className="bb-kanban__lane-empty">No threads</p>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </section>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "board", title: "Thread Kanban", icon: "Columns", path: "board", component: Board });
});
