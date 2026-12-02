const HOUR_MS = 60 * 60 * 1_000;
const WINDOW_MS = new Map([
  ["five-hour", 5 * HOUR_MS],
  ["daily", 24 * HOUR_MS],
  ["weekly", 7 * 24 * HOUR_MS],
]);

interface ForecastWindow {
  kind?: string;
  usedPercent: number;
  resetsAt: string | null;
}

/** Extrapolate the measurement's average pace over a known quota period. */
export function projectedUsage(window: ForecastWindow, observedAt: number | null, now: number): number | null {
  const duration = WINDOW_MS.get(window.kind ?? "");
  const end = window.resetsAt === null ? NaN : Date.parse(window.resetsAt);
  if (duration === undefined || observedAt === null || !Number.isFinite(observedAt) || observedAt > now
    || !Number.isFinite(end) || end <= now || !Number.isFinite(window.usedPercent) || window.usedPercent < 0) return null;
  const elapsed = observedAt - (end - duration);
  if (elapsed <= 0 || elapsed > duration) return null;
  const projected = window.usedPercent * duration / elapsed;
  return Number.isFinite(projected) ? projected : null;
}

export type UsageTone = "green" | "yellow" | "red";

export function limitUsageTone(percent: number): UsageTone {
  if (percent >= 98) return "red";
  if (percent > 80) return "yellow";
  return "green";
}

export function forecastDetails(projected: number, window: ForecastWindow): string {
  if (!Number.isFinite(projected) || projected < 0) return "Forecast: unavailable";
  // Round upward so a real overage never appears as a forecast of exactly 100%.
  const percent = projected <= Number.MAX_VALUE / 10 ? Math.ceil(projected * 10) / 10 : projected;
  const forecast = `Forecast: ~${percent}% at reset`;
  if (projected <= 100) return forecast;

  const duration = WINDOW_MS.get(window.kind ?? "");
  const reset = window.resetsAt === null ? NaN : Date.parse(window.resetsAt);
  if (duration === undefined || !Number.isFinite(reset)) return forecast;

  // Equivalent to reset - (start + duration * 100 / projected), without timestamp cancellation.
  const lead = duration * (1 - 100 / projected);
  const minute = 60 * 1_000;
  const exhaustion = new Date(Math.round((reset - lead) / minute) * minute);
  if (!Number.isFinite(exhaustion.getTime()) || lead <= 0) return forecast;
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${pad(exhaustion.getDate())}.${pad(exhaustion.getMonth() + 1)} ${pad(exhaustion.getHours())}:${pad(exhaustion.getMinutes())}`;

  // Keep both displayed estimates within a minute of the calculated exhaustion.
  const minutes = Math.round(lead / minute);
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor(minutes / 60) % 24;
  const remainingMinutes = minutes % 60;
  const beforeReset = lead < minute ? "<1m" : [
    days > 0 ? `${days}d` : "",
    hours > 0 ? `${hours}h` : "",
    remainingMinutes > 0 ? `${remainingMinutes}m` : "",
  ].filter(Boolean).join(" ");
  return `${forecast}\nExhaustion: ~${date}\nBefore reset: ${beforeReset}`;
}
