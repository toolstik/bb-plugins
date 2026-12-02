import assert from "node:assert/strict";
import test from "node:test";
import { forecastDetails, limitUsageTone, projectedUsage } from "./forecast.ts";

const HOUR = 60 * 60 * 1_000;
const START = Date.parse("2026-11-16T00:00:00Z");
function quota(kind = "five-hour", usedPercent = 60, hours = 5) {
  return { kind, usedPercent, resetsAt: new Date(START + hours * HOUR).toISOString() };
}

test("60% spent halfway through each known period projects 120%", () => {
  for (const [kind, hours] of [["five-hour", 5], ["daily", 24], ["weekly", 168]] as const) {
    const at = START + hours * HOUR / 2;
    assert.equal(projectedUsage(quota(kind, 60, hours), at, at), 120);
  }
});

test("half the allowance halfway through the period reaches exactly 100%", () => {
  const at = START + 2.5 * HOUR;
  assert.equal(projectedUsage(quota("five-hour", 50), at, at), 100);
  assert.equal(projectedUsage(quota("five-hour", 20), at, at), 40);
  assert.equal(projectedUsage(quota("five-hour", 0), at, at), 0);
});

test("uses the measurement time so rereading cached data does not change its pace", () => {
  const at = START + 2.5 * HOUR;
  assert.equal(projectedUsage(quota(), at, at + HOUR), 120);
});

test("unknown periods and missing or invalid timings have no forecast", () => {
  const at = START + HOUR;
  for (const kind of [undefined, "custom", "monthly", "toString"]) {
    assert.equal(projectedUsage({ ...quota(), kind }, at, at), null);
  }
  for (const resetsAt of [null, "invalid"]) {
    assert.equal(projectedUsage({ ...quota(), resetsAt }, at, at), null);
  }
  for (const observedAt of [null, NaN, Infinity, at + 1, START, START - 1]) {
    assert.equal(projectedUsage(quota(), observedAt, at), null);
  }
});

test("suppresses expired windows and invalid usage", () => {
  const at = START + 2.5 * HOUR;
  assert.equal(projectedUsage(quota(), at, START + 5 * HOUR), null);
  assert.equal(projectedUsage(quota(), at, START + 6 * HOUR), null);
  for (const usedPercent of [-1, NaN, Infinity]) {
    assert.equal(projectedUsage(quota("five-hour", usedPercent), at, at), null);
  }
});

test("limit usage colors follow exact thresholds without rounding", () => {
  for (const [percent, tone] of [
    [0, "green"],
    [80, "green"],
    [80.01, "yellow"],
    [97.99, "yellow"],
    [98, "red"],
    [100, "red"],
  ] as const) {
    assert.equal(limitUsageTone(percent), tone);
  }
});

test("tooltip calculates exhaustion for each known period in local time", () => {
  for (const [kind, hours, day, hour, minute, lead] of [
    ["five-hour", 5, 16, 4, 10, "50m"],
    ["daily", 24, 16, 20, 0, "4h"],
    ["weekly", 168, 21, 20, 0, "1d 4h"],
  ] as const) {
    const start = new Date(2026, 10, 16, 0, 0).getTime();
    const window = { ...quota(kind), resetsAt: new Date(start + hours * HOUR).toISOString() };
    const pad = (value: number) => String(value).padStart(2, "0");
    assert.equal(forecastDetails(120, window), `Forecast: ~120% at reset\nExhaustion: ~${day}.11 ${pad(hour)}:${pad(minute)}\nBefore reset: ${lead}`);
  }
});

test("tooltip preserves days, hours and minutes in a multi-day lead", () => {
  const reset = new Date(2026, 10, 23, 12, 0);
  const window = { ...quota("weekly"), resetsAt: reset.toISOString() };
  const projected = 168 / (168 - 26.5) * 100;
  assert.match(forecastDetails(projected, window), /\nExhaustion: ~22\.11 09:30\nBefore reset: 1d 2h 30m$/);
});

test("tooltip shows only the forecast without overage", () => {
  for (const percent of [0, 40, 100]) {
    assert.equal(forecastDetails(percent, quota()), `Forecast: ~${percent}% at reset`);
  }
});

test("tiny overage rounds upward and retains a sub-minute lead", () => {
  const window = { ...quota(), resetsAt: new Date(2026, 10, 16, 5, 0).toISOString() };
  assert.equal(forecastDetails(100.001, window), "Forecast: ~100.1% at reset\nExhaustion: ~16.11 05:00\nBefore reset: <1m");
});

test("exhaustion time and lead round to the nearest minute", () => {
  const window = { ...quota(), resetsAt: new Date(2026, 10, 16, 5, 0).toISOString() };
  for (const [leadMinutes, date, lead] of [
    [89.4, "03:31", "1h 29m"],
    [89.6, "03:30", "1h 30m"],
    [59.6, "04:00", "1h"],
  ] as const) {
    const projected = 300 / (300 - leadMinutes) * 100;
    assert.match(forecastDetails(projected, window), new RegExp(`\\nExhaustion: ~16\\.11 ${date}\\nBefore reset: ${lead}$`));
  }
});

test("tooltip omits exhaustion when timing is unavailable", () => {
  for (const resetsAt of [null, "invalid", "999999-01-01"]) {
    assert.equal(forecastDetails(120, { ...quota(), resetsAt }), "Forecast: ~120% at reset");
  }
  for (const kind of [undefined, "custom", "monthly", "toString"]) {
    assert.equal(forecastDetails(120, { ...quota(), kind }), "Forecast: ~120% at reset");
  }
  for (const projected of [NaN, Infinity, -Infinity, -1]) {
    assert.equal(forecastDetails(projected, quota()), "Forecast: unavailable");
  }
});

test("tooltip does not change when cached usage is read later", () => {
  const window = quota();
  const at = START + 2.5 * HOUR;
  const initial = projectedUsage(window, at, at)!;
  const cached = projectedUsage(window, at, at + HOUR)!;
  assert.equal(forecastDetails(initial, window), forecastDetails(cached, window));
});
