import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const columns = [
  { id: "active", label: "Active" },
  { id: "waiting", label: "Waiting" },
  { id: "done", label: "Done" },
] as const;

export const columnSchema = z.enum(columns.map(({ id }) => id));
export type Column = z.infer<typeof columnSchema>;

const storedColumnSchema = columnSchema.catch("active");

export function normalizeStoredColumn(value: unknown): Column {
  return storedColumnSchema.parse(value === "blocked" ? "waiting" : value);
}

export const threadIdSchema = z.string().regex(/^thr_[a-zA-Z0-9_-]+$/).max(128);
export const columnTag = (threadId: string) => `column:${threadId}`;

export const moveSchema = z.object({
  threadId: threadIdSchema,
  column: columnSchema,
}).strict();

const readColumns = {
  input: z.object({ keys: z.array(threadIdSchema) }).strict(),
  output: z.record(threadIdSchema, columnSchema),
  keyTags: (threadId: string) => [columnTag(threadId)],
};

export const contract = {
  // The method name separates the board's cache from earlier column enums.
  cardColumns: readColumns,
  columns: readColumns,
  move: {
    input: moveSchema,
    output: moveSchema,
  },
} satisfies PluginRpcContract;
