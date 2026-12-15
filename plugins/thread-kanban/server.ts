import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import {
  columnSchema,
  columnTag,
  contract,
  moveSchema,
  threadIdSchema,
  type Column,
} from "./contract";

const metadataBatchSize = 200;
const storedColumnSchema = columnSchema.catch("active");
const toolName = "thread_kanban_move";

const threadPositional = {
  name: "thread-id",
  description: "Thread ID. Defaults to the thread running the command.",
} as const;
const jsonOption = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

function resolveThreadId(explicit: string | undefined, current: string | undefined) {
  const threadId = explicit ?? current;
  if (threadId === undefined) {
    throw new PluginCliError("A thread ID is required.", {
      code: "thread_required",
      hint: "Run the command from a bb thread or pass a thread ID.",
    });
  }
  const parsed = threadIdSchema.safeParse(threadId);
  if (!parsed.success) {
    throw new PluginCliError("Invalid thread ID.", { code: "invalid_thread_id" });
  }
  return parsed.data;
}

function formatPosition({ threadId, column }: { threadId: string; column: Column }) {
  return `Thread ${threadId} is in ${column}.`;
}

export default function plugin(bb: BbPluginApi) {
  async function readColumns(keys: readonly string[], signal?: AbortSignal) {
    const threadIds = [...new Set(keys)];
    const result: Record<string, Column> = {};
    for (let offset = 0; offset < threadIds.length; offset += metadataBatchSize) {
      const batch = threadIds.slice(offset, offset + metadataBatchSize);
      const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({
        threadIds: batch,
        signal,
      });
      const stored = new Map(threads.map(({ threadId, metadata }) => [threadId, metadata.column]));
      for (const threadId of batch) {
        const column = stored.get(threadId);
        result[threadId] = storedColumnSchema.parse(column === "blocked" ? "waiting" : column);
      }
    }
    return result;
  }

  async function requireBoardThread(threadId: string, signal?: AbortSignal) {
    const thread = await bb.sdk.threads.get({ threadId, signal });
    if (thread.visibility !== "visible" || thread.archivedAt !== null || thread.deletedAt !== null) {
      throw new Error(`Thread ${threadId} is hidden, archived, or deleted.`);
    }
  }

  async function moveThread(threadId: string, column: Column, signal?: AbortSignal) {
    await requireBoardThread(threadId, signal);
    // Once the write starts, wait for its result so a successful write also refreshes the board.
    signal?.throwIfAborted();
    await bb.sdk.threads.updatePluginMetadata({ threadId, set: { column } });
    bb.rpc.experimental_invalidate([columnTag(threadId)]);
    return { threadId, column };
  }

  bb.rpc.register(contract, {
    columns: ({ keys }, { experimental_signal }) => readColumns(keys, experimental_signal),
    move: ({ threadId, column }, { experimental_signal }) =>
      moveThread(threadId, column, experimental_signal),
  });

  bb.cli.register(
    defineCli({
      name: "thread-kanban",
      summary: "Read and move thread cards on the Kanban board",
      commands: {
        move: cliCommand({
          summary: "Move a thread card to a column",
          positionals: [
            {
              name: "column",
              description: `Column ID (${columnSchema.options.join(", ")})`,
              required: true,
            },
            threadPositional,
          ],
          options: { json: jsonOption },
          async run({ positionals, options }, ctx) {
            const parsed = columnSchema.safeParse(positionals.column);
            if (!parsed.success) {
              throw new PluginCliError("Invalid Kanban column.", {
                code: "invalid_column",
                hint: `Use ${columnSchema.options.join(", ")}.`,
              });
            }
            const threadId = resolveThreadId(positionals["thread-id"], ctx.threadId);
            const result = await moveThread(threadId, parsed.data, ctx.signal);
            return {
              exitCode: 0,
              stdout: options.json ? JSON.stringify(result) : formatPosition(result),
            };
          },
        }),
        status: cliCommand({
          summary: "Show a thread card's current column",
          positionals: [threadPositional],
          options: { json: jsonOption },
          async run({ positionals, options }, ctx) {
            const threadId = resolveThreadId(positionals["thread-id"], ctx.threadId);
            await requireBoardThread(threadId, ctx.signal);
            const columns = await readColumns([threadId], ctx.signal);
            const result = { threadId, column: columns[threadId] };
            return {
              exitCode: 0,
              stdout: options.json ? JSON.stringify(result) : formatPosition(result),
            };
          },
        }),
      },
    }),
  );

  bb.agents.registerTool({
    name: toolName,
    description: "Move the current thread's Kanban card to a column.",
    parameters: moveSchema.pick({ column: true }),
    async execute({ column }, { threadId, signal }) {
      return formatPosition(await moveThread(threadId, column, signal));
    },
  });

  bb.agents.configure(({ origin }) => {
    if (origin.kind === "fork" && origin.pluginId === "side-chat") {
      return { tools: [], skills: [] };
    }
    return {
      tools: [toolName],
      skills: ["thread-kanban"],
      instructions: [
        `For substantive tasks, update your own thread's Kanban card with \`${toolName}\`. If that tool is unavailable, run \`bb thread-kanban move <column>\` from your thread.`,
        "Use `active` when starting or resuming work, `waiting` when input or an external dependency blocks progress, and `done` only after completing the task.",
        "Leave the card unchanged during casual chat.",
      ].join(" "),
    };
  });
}
