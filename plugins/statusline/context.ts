import type { useSdk } from "@get-bb/plugin-sdk/app";
import type { UsageTone } from "./forecast";

type Sdk = ReturnType<typeof useSdk>;
type Thread = Awaited<ReturnType<Sdk["threads"]["get"]>>;
type Command = Awaited<ReturnType<Sdk["projects"]["commands"]>>["commands"][number];

export function contextTone(percent: number): UsageTone {
  if (percent >= 80) return "red";
  if (percent >= 65) return "yellow";
  return "green";
}

export function canCompactThread(thread: Pick<Thread, "status" | "archivedAt" | "deletedAt"> | null, isRunning: boolean): boolean {
  return !isRunning && thread !== null && thread.archivedAt === null && thread.deletedAt === null
    && (thread.status === "idle" || thread.status === "error");
}

export function isNativeCompactCommand(command: Command): boolean {
  if (command.name !== "compact" || command.source !== "command" || command.origin !== "builtin") return false;
  // Newer BBs mark their own standalone commands. Earlier catalogs use BB's built-in description.
  return "submitOnSelect" in command ? command.submitOnSelect === true : command.description === "Compact context";
}
