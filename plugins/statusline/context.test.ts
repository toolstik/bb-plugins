import assert from "node:assert/strict";
import test from "node:test";
import { canCompactThread, contextTone, isNativeCompactCommand } from "./context.ts";

test("context colors change at exactly 65% and 80%", () => {
  assert.equal(contextTone(64.99), "green");
  assert.equal(contextTone(65), "yellow");
  assert.equal(contextTone(79.99), "yellow");
  assert.equal(contextTone(80), "red");
});

test("manual compaction requires a writable idle or errored thread", () => {
  const thread = { status: "idle", archivedAt: null, deletedAt: null } as const;
  assert.equal(canCompactThread(thread, false), true);
  assert.equal(canCompactThread({ ...thread, status: "error" }, false), true);
  assert.equal(canCompactThread(thread, true), false);
  for (const status of ["pending", "starting", "active", "stopping"] as const) {
    assert.equal(canCompactThread({ ...thread, status }, false), false);
  }
  assert.equal(canCompactThread({ ...thread, archivedAt: 1 }, false), false);
  assert.equal(canCompactThread({ ...thread, deletedAt: 1 }, false), false);
  assert.equal(canCompactThread(null, false), false);
});

test("recognizes BB's built-in compact command across catalog versions", () => {
  const command = { name: "compact", source: "command", origin: "builtin", description: "Compact context", argumentHint: null } as const;
  assert.equal(isNativeCompactCommand(command), true);
  assert.equal(isNativeCompactCommand({ ...command, description: "Provider command" }), false);
  assert.equal(isNativeCompactCommand({ ...command, origin: "project" }), false);
  assert.equal(isNativeCompactCommand({ ...command, source: "skill" }), false);
  const native = { ...command, submitOnSelect: true };
  const provider = { ...command, submitOnSelect: false };
  assert.equal(isNativeCompactCommand(native), true);
  assert.equal(isNativeCompactCommand(provider), false);
});
