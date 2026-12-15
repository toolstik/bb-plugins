import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const columns = [
  { id: "backlog", label: "Backlog" },
  { id: "in-progress", label: "In progress" },
  { id: "blocked", label: "Blocked" },
  { id: "done", label: "Done" },
] as const;

export const columnSchema = z.enum(columns.map(({ id }) => id));
export type Column = z.infer<typeof columnSchema>;

export const threadIdSchema = z.string().regex(/^thr_[a-zA-Z0-9_-]+$/).max(128);
export const columnTag = (threadId: string) => `column:${threadId}`;

export const moveSchema = z.object({
  threadId: threadIdSchema,
  column: columnSchema,
}).strict();

export const contract = {
  columns: {
    input: z.object({ keys: z.array(threadIdSchema) }).strict(),
    output: z.record(threadIdSchema, columnSchema),
    keyTags: (threadId) => [columnTag(threadId)],
  },
  move: {
    input: moveSchema,
    output: moveSchema,
  },
} satisfies PluginRpcContract;
