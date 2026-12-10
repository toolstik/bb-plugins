// bb-plugin-statusline - frontend entry.
//
// A one-line status bar above the composer, modeled on the Claude Code
// status line: how full the thread's context window is (percent and tokens)
// and how much of the provider's subscription windows (5-hour, weekly) is
// used, with the time each window resets.
//
// Context usage comes from sdk.threads.context, polled often while the agent
// runs. Limits come from the plugin's server (`usage_limits`), which picks the
// freshest cached measurement among bb's usage sources (the provider plugin,
// Account Pooler); one request per minute is shared by every composer in the
// window, and after a failure the last good numbers stay on screen.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import * as Tooltip from "@radix-ui/react-tooltip";
import { definePluginApp, experimental_Icon as Icon, useComposer, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { canCompactThread, contextTone, isNativeCompactCommand } from "./context";
import type { Limits, rpcContract, UsageWindow } from "./server";
import { forecastDetails, limitUsageTone, projectedUsage, type UsageTone } from "./forecast";

const CONTEXT_POLL_RUNNING_MS = 5_000;
const CONTEXT_POLL_IDLE_MS = 60_000;
const LIMITS_POLL_MS = 60_000;
const LIMITS_MIN_INTERVAL_MS = 30_000;
const CLOCK_TICK_MS = 30_000;

type Sdk = ReturnType<typeof useSdk>;
type ContextUsage = NonNullable<Awaited<ReturnType<Sdk["threads"]["context"]>>["usage"]>;
type Thread = Awaited<ReturnType<Sdk["threads"]["get"]>>;
type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type OkUsage = NonNullable<Limits["usage"]>;

interface LimitsState {
  /** Last successful measurement, kept through later failures. */
  usage: OkUsage | null;
  observedAt: number | null;
  /** Why the latest attempt failed, or null when it succeeded. */
  error: string | null;
  fetchedAt: number | null;
}

interface LimitsEntry {
  state: LimitsState;
  inflight: boolean;
  listeners: Set<() => void>;
}

// One entry per provider, shared by all composers of this app window.
const limitsByProvider = new Map<string, LimitsEntry>();

function limitsEntry(providerId: string): LimitsEntry {
  let entry = limitsByProvider.get(providerId);
  if (entry === undefined) {
    entry = { state: { usage: null, observedAt: null, error: null, fetchedAt: null }, inflight: false, listeners: new Set() };
    limitsByProvider.set(providerId, entry);
  }
  return entry;
}

function refreshLimits(rpc: Rpc, providerId: string): void {
  const entry = limitsEntry(providerId);
  const last = entry.state.fetchedAt;
  if (entry.inflight || (last !== null && Date.now() - last < LIMITS_MIN_INTERVAL_MS)) return;
  entry.inflight = true;
  const previous = { usage: entry.state.usage, observedAt: entry.state.observedAt };
  rpc
    .call("usage_limits", { providerId })
    .then(
      (result): Omit<LimitsState, "fetchedAt"> =>
        result.usage !== null
          ? { usage: result.usage, observedAt: result.observedAt ?? Date.now(), error: null }
          : { ...previous, error: result.error },
      (cause: unknown) => ({ ...previous, error: cause instanceof Error ? cause.message : String(cause) }),
    )
    .then((next) => {
      entry.state = { ...next, fetchedAt: Date.now() };
      entry.inflight = false;
      for (const listener of entry.listeners) listener();
    });
}

function useLimits(rpc: Rpc, providerId: string | null, isRunning: boolean): LimitsState | null {
  const [state, setState] = useState<LimitsState | null>(null);
  useEffect(() => {
    if (providerId === null) {
      setState(null);
      return;
    }
    const entry = limitsEntry(providerId);
    const sync = () => setState(entry.state);
    entry.listeners.add(sync);
    sync();
    refreshLimits(rpc, providerId);
    const timer = setInterval(() => refreshLimits(rpc, providerId), LIMITS_POLL_MS);
    return () => {
      entry.listeners.delete(sync);
      clearInterval(timer);
    };
  }, [rpc, providerId]);
  // A finished turn has spent quota.
  const wasRunning = useRef(isRunning);
  useEffect(() => {
    if (wasRunning.current && !isRunning && providerId !== null) refreshLimits(rpc, providerId);
    wasRunning.current = isRunning;
  }, [rpc, providerId, isRunning]);
  return state;
}

function useContextUsage(sdk: Sdk, threadId: string | null, isRunning: boolean, refresh: number): ContextUsage | null {
  const [context, setContext] = useState<{ threadId: string; usage: ContextUsage | null } | null>(null);
  useEffect(() => {
    if (threadId === null) return;
    const controller = new AbortController();
    const load = () => {
      sdk.threads.context({ threadId, signal: controller.signal }).then(
        (result) => {
          if (!controller.signal.aborted) setContext({ threadId, usage: result.usage });
        },
        () => {},
      );
    };
    load();
    const timer = setInterval(load, isRunning ? CONTEXT_POLL_RUNNING_MS : CONTEXT_POLL_IDLE_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [sdk, threadId, isRunning, refresh]);
  return context?.threadId === threadId ? context.usage : null;
}

function useThread(sdk: Sdk, threadId: string | null, isRunning: boolean): Thread | null {
  const [thread, setThread] = useState<Thread | null>(null);
  useEffect(() => {
    if (threadId === null) return;
    const controller = new AbortController();
    sdk.threads.get({ threadId, signal: controller.signal }).then(
      (thread) => {
        if (!controller.signal.aborted) setThread(thread);
      },
      () => {
        if (!controller.signal.aborted) setThread(null);
      },
    );
    return () => controller.abort();
  }, [sdk, threadId, isRunning]);
  return thread?.id === threadId ? thread : null;
}

/** Model of the thread: the composer's picker, else the model of the latest requested turn. */
function useThreadModel(sdk: Sdk, threadId: string | null, picked: string | null, isRunning: boolean): string | null {
  const [lastTurnModel, setLastTurnModel] = useState<string | null>(null);
  useEffect(() => {
    setLastTurnModel(null);
  }, [threadId]);
  useEffect(() => {
    if (threadId === null || picked !== null) return;
    const controller = new AbortController();
    sdk.threads.events
      .list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "1", signal: controller.signal })
      .then(
        (rows) => {
          const data = rows[0]?.data as { execution?: { model?: unknown } } | undefined;
          const model = data?.execution?.model;
          if (!controller.signal.aborted && typeof model === "string") setLastTurnModel(model);
        },
        () => {},
      );
    return () => controller.abort();
  }, [sdk, threadId, picked, isRunning]);
  return picked ?? lastTurnModel;
}

function useNow(): number {
  const [, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return Date.now();
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 2)}M`;
  if (tokens >= 1_000) return `${+(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  return String(tokens);
}

function formatClock(date: Date): string {
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * Reset moment rounded to the nearest whole minute: limits reset on a whole
 * minute, but the provider reports it a fraction of a second off either way,
 * e.g. 00:59:59.710 or 01:00:00.300 for a reset at 01:00.
 */
function resetDate(iso: string): Date | null {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : new Date(Math.round(at / 60_000) * 60_000);
}

/** Local reset time; windows longer than five hours add "dd.MM" when the reset is not today. */
function formatReset(iso: string, kind: string | undefined, now: number): string | null {
  const date = resetDate(iso);
  if (date === null) return null;
  if (kind === "five-hour" || sameDay(date, new Date(now))) return formatClock(date);
  const day = date.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit" }).replace("/", ".");
  return `${day} ${formatClock(date)}`;
}

function windowLabel(window: UsageWindow): string {
  if (window.kind === "custom" && window.cost) {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(window.cost.limitUsdCents / 100);
  }
  switch (window.kind) {
    case "five-hour":
      return "5h";
    case "daily":
      return "1d";
    case "weekly":
      return "7d";
    default:
      return window.label;
  }
}

const TEXT_COLOR: Record<UsageTone, string> = {
  green: "text-green-500",
  yellow: "text-yellow-500",
  red: "text-red-500",
};
const FILL_COLOR: Record<UsageTone, string> = {
  green: "bg-green-500",
  yellow: "bg-yellow-500",
  red: "bg-red-500",
};

function Meter({ percent, tone }: { percent: number; tone: UsageTone }) {
  return (
    <span aria-hidden className="relative inline-block h-1.5 w-10 overflow-hidden rounded-full bg-border">
      <span
        className={`absolute inset-y-0 left-0 rounded-full ${FILL_COLOR[tone]}`}
        style={{ width: `${Math.min(Math.max(percent, 0), 100)}%` }}
      />
    </span>
  );
}

interface SegmentLabelProps {
  label: string;
  percent: number;
  tone: UsageTone;
  details: ReactNode;
}

const SEGMENT_CLASS = "inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring rounded-sm";
const TIP_CLASS = "max-w-[min(360px,calc(100vw-16px))] rounded-md border border-border bg-popover text-xs text-popover-foreground shadow-md";

function SegmentLabel({ label, percent, tone, details }: SegmentLabelProps) {
  return (
    <>
      <span className={TEXT_COLOR[tone]}>{label}</span>
      <Meter percent={percent} tone={tone} />
      <span className={TEXT_COLOR[tone]}>{Math.round(percent)}%</span>
      {details}
    </>
  );
}

function Segment({ title, ...label }: SegmentLabelProps & { title: string }) {
  return (
    <Tooltip.Provider delayDuration={200}><Tooltip.Root><Tooltip.Trigger asChild>
      <span tabIndex={0} className={SEGMENT_CLASS}><SegmentLabel {...label} /></span>
    </Tooltip.Trigger>
      <Tooltip.Portal><Tooltip.Content
        data-bb-plugin="statusline" data-bb-plugin-root="statusline"
        side="top" sideOffset={6} collisionPadding={8}
        className={`${TIP_CLASS} px-3 py-2`}
        style={{ zIndex: 2147483647, whiteSpace: "pre-line" }}>
        {title}
      </Tooltip.Content></Tooltip.Portal>
    </Tooltip.Root></Tooltip.Provider>
  );
}

function useCompactSupport(sdk: Sdk, thread: Thread | null, check: number) {
  const projectId = thread?.projectId;
  const provider = thread?.providerId;
  const environmentId = thread?.environmentId ?? undefined;
  const [support, setSupport] = useState<"checking" | "supported" | "unsupported" | "error">("checking");
  useEffect(() => {
    if (check === 0 || projectId === undefined || provider === undefined) return;
    const controller = new AbortController();
    setSupport("checking");
    const workspace = environmentId === undefined ? {} : { environmentId };
    sdk.projects.commands({ projectId, provider, ...workspace, signal: controller.signal }).then(
      ({ commands }) => {
        if (!controller.signal.aborted) setSupport(commands.some(isNativeCompactCommand) ? "supported" : "unsupported");
      },
      () => {
        if (!controller.signal.aborted) setSupport("error");
      },
    );
    return () => controller.abort();
  }, [sdk, projectId, provider, environmentId, check]);
  return support;
}

function CompactPopover({ sdk, threadId, thread, isRunning, title, label, onCompactStarted }: {
  sdk: Sdk;
  threadId: string;
  thread: Thread | null;
  isRunning: boolean;
  title: string;
  label: SegmentLabelProps;
  onCompactStarted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [supportCheck, setSupportCheck] = useState(0);
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestPending = useRef(false);
  const hoverOpened = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const compactButton = useRef<HTMLButtonElement>(null);
  const support = useCompactSupport(sdk, thread, supportCheck);
  const threadReady = canCompactThread(thread, isRunning);
  const blocked = !threadReady || support !== "supported" || pending;

  useEffect(() => () => clearTimeout(closeTimer.current), []);

  function changeOpen(next: boolean) {
    clearTimeout(closeTimer.current);
    if (next && (supportCheck === 0 || support === "error")) setSupportCheck(supportCheck + 1);
    setOpen(next);
  }

  function closeAfterHover() {
    if (!hoverOpened.current) return;
    // Let the pointer cross the space between the meter and the floating panel.
    closeTimer.current = setTimeout(() => setOpen(false), 180);
  }

  async function compact() {
    if (blocked || requestPending.current) return;
    requestPending.current = true;
    setPending(true);
    setSubmitted(false);
    setError(null);
    try {
      await sdk.threads.compact({ threadId });
      setSubmitted(true);
      onCompactStarted();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      requestPending.current = false;
      setPending(false);
    }
  }

  let status = null;
  if (pending) status = "Запускается сжатие контекста…";
  else if (isRunning) status = "Дождитесь завершения текущего хода";
  else if (thread === null) status = "Состояние треда недоступно";
  else if (!threadReady) status = "Сжатие контекста недоступно в текущем состоянии треда";
  else if (support === "checking") status = "Проверяем поддержку…";
  else if (support === "unsupported") status = "Провайдер не поддерживает ручное сжатие контекста";
  else if (support === "error") status = "Не удалось проверить поддержку сжатия контекста";
  else if (submitted) status = "Запрос на сжатие контекста принят";

  return (
    <Popover.Root open={open} onOpenChange={(next) => {
      if (next) hoverOpened.current = false;
      changeOpen(next);
    }}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`${SEGMENT_CLASS} cursor-pointer`}
          aria-label={`Context usage: ${Math.round(label.percent)}%`}
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return;
            clearTimeout(closeTimer.current);
            if (!open) {
              hoverOpened.current = true;
              changeOpen(true);
            }
          }}
          onPointerLeave={closeAfterHover}
          onClick={(event) => {
            if (open && hoverOpened.current) {
              event.preventDefault();
              compactButton.current?.focus();
            }
          }}>
          <SegmentLabel {...label} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          data-bb-plugin="statusline" data-bb-plugin-root="statusline"
          aria-label="Context usage"
          side="top" sideOffset={6} collisionPadding={8}
          className={`${TIP_CLASS} flex w-max flex-col-reverse gap-1 px-2 py-1 data-[side=bottom]:flex-col`}
          style={{ zIndex: 2147483647 }}
          onPointerEnter={() => clearTimeout(closeTimer.current)}
          onPointerLeave={closeAfterHover}
          onFocusCapture={() => {
            hoverOpened.current = false;
            clearTimeout(closeTimer.current);
          }}
          onOpenAutoFocus={(event) => { if (hoverOpened.current) event.preventDefault(); }}
          onCloseAutoFocus={(event) => { if (hoverOpened.current) event.preventDefault(); }}>
          <div className="flex items-start gap-2">
            <span className="min-w-0 leading-5">{title}</span>
            <button
              ref={compactButton}
              type="button"
              aria-disabled={blocked}
              className="h-5 shrink-0 rounded-sm border border-border px-1.5 text-[11px] font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-disabled:opacity-50"
              onClick={compact}>
              Compact
            </button>
          </div>
          <div className={status === null && error === null ? "sr-only" : "break-words [contain:inline-size]"}>
            <p className="text-muted-foreground" role="status">{status}</p>
            {error === null ? null : <p className="text-red-500" role="alert">{error}</p>}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ContextSegment({ usage, sdk, threadId, thread, isRunning, onCompactStarted }: {
  usage: ContextUsage;
  sdk: Sdk;
  threadId: string;
  thread: Thread | null;
  isRunning: boolean;
  onCompactStarted: () => void;
}) {
  const window = usage.modelContextWindow;
  const percent = window > 0 ? (usage.usedTokens / window) * 100 : 0;
  const compactAt = usage.snapshot?.autoCompactAtTokens ?? null;
  const title = [
    `Context: ${usage.usedTokens.toLocaleString("en-US")} of ${window.toLocaleString("en-US")} tokens`,
    usage.estimated ? "estimated" : null,
    compactAt === null ? null : `auto-compact at ${compactAt.toLocaleString("en-US")}`,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  const tone = contextTone(percent);
  const label = {
    label: "ctx",
    percent,
    tone,
    details: <span>{formatTokens(usage.usedTokens)}/{formatTokens(window)}</span>,
  };
  return tone === "green"
    ? <Segment title={title} {...label} />
    : <CompactPopover sdk={sdk} threadId={threadId} thread={thread} isRunning={isRunning} title={title} label={label} onCompactStarted={onCompactStarted} />;
}

function WindowSegment({ window, observedAt, now, error }: { window: UsageWindow; observedAt: number | null; now: number; error: string | null }) {
  const percent = window.usedPercent;
  const reset = window.resetsAt === null ? null : formatReset(window.resetsAt, window.kind, now);
  const resetAt = window.resetsAt === null ? null : resetDate(window.resetsAt);
  const forecast = projectedUsage(window, observedAt, now);
  const projectedTone = forecast === null ? null : limitUsageTone(forecast);
  const summary = [
    `${window.label}: ${Math.round(percent)}% used`,
    window.cost ? `$${(window.cost.usedUsdCents / 100).toFixed(4)} of $${(window.cost.limitUsdCents / 100).toFixed(2)}` : null,
    resetAt === null
      ? null
      : `Reset: ${resetAt.toLocaleString("en-GB", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).replace("/", ".").replace(",", "")}`,
    error === null ? null : `Last refresh failed: ${error}`,
  ]
    .filter((part) => part !== null)
    .join("\n");
  const title = forecast === null ? summary : `${summary}\n${forecastDetails(forecast, window)}`;
  return (
    <Segment
      title={title}
      label={windowLabel(window)}
      percent={percent}
      tone={limitUsageTone(percent)}
      details={
        <>
          {percent > 10 && forecast !== null && (projectedTone === "yellow" || projectedTone === "red") && <Icon
            name={projectedTone === "yellow" ? "AlertTriangle" : "AlertCircle"}
            aria-label={`Projected usage: ${Math.round(forecast)}% of the limit (${forecast > 100 ? "over limit" : "high usage"})`}
            className={`h-3 w-3 shrink-0 ${TEXT_COLOR[projectedTone]}`}
          />}
          {reset === null ? null : <span>↻ {reset}</span>}
        </>
      }
    />
  );
}

function matchesModel(windowModel: string, model: string | null): boolean {
  return model !== null && model.toLowerCase().includes(windowModel.toLowerCase());
}

/**
 * Windows worth showing for the current model. A model-specific window (the
 * Fable weekly limit) is hidden unless the thread runs that model; when it
 * does, it competes with the general window of the same kind and only the
 * more used of the two stays.
 */
function visibleWindows(windows: UsageWindow[], model: string | null): UsageWindow[] {
  const general = windows.filter((window) => !window.model);
  const specific = windows.filter((window) => window.model && matchesModel(window.model, model));
  const result = [...general];
  for (const window of specific) {
    const index = result.findIndex((other) => other.kind !== undefined && other.kind === window.kind);
    if (index === -1) result.push(window);
    else if (window.usedPercent > result[index].usedPercent) result[index] = window;
  }
  return result;
}

function LimitsSegments({ limits, model, now }: { limits: LimitsState; model: string | null; now: number }) {
  const { usage, error, observedAt } = limits;
  if (usage === null) {
    if (error === null) return null;
    return (
      <span title={error} className="whitespace-nowrap text-muted-foreground/70">
        limits unavailable
      </span>
    );
  }
  const windows = visibleWindows(usage.windows as UsageWindow[], model);
  return (
    <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1">
      {windows.map((window, index) => (
        <WindowSegment key={`${window.label}-${index}`} window={window} observedAt={observedAt} now={now} error={error} />
      ))}
    </span>
  );
}

function StatusLine() {
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const composer = useComposer();
  const [contextRefresh, setContextRefresh] = useState(0);
  const threadId = composer.scope.kind === "new-thread" ? null : composer.scope.threadId;
  const thread = useThread(sdk, threadId, composer.isRunning);
  const providerId = threadId === null ? (composer.selection?.providerId ?? null) : (thread?.providerId ?? null);
  const context = useContextUsage(sdk, threadId, composer.isRunning, contextRefresh);
  const limits = useLimits(rpc, providerId, composer.isRunning);
  const model = useThreadModel(sdk, threadId, composer.selection?.model ?? null, composer.isRunning);
  const now = useNow();
  if (context === null && (limits === null || (limits.usage === null && limits.error === null))) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-2 pb-1 font-mono text-[11px] tabular-nums leading-4">
      {context === null || threadId === null ? null : (
        <ContextSegment
          key={threadId}
          usage={context}
          sdk={sdk}
          threadId={threadId}
          thread={thread}
          isRunning={composer.isRunning}
          onCompactStarted={() => setContextRefresh((refresh) => refresh + 1)}
        />
      )}
      {limits === null ? null : <LimitsSegments limits={limits} model={model} now={now} />}
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "statusline",
    scopes: ["thread", "new-thread"],
    banners: [{ id: "statusline", chrome: "bare", component: StatusLine }],
  });
});
