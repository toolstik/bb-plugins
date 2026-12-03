import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  THREAD_DELTA_NOTIFICATION_METHOD,
  threadDeltaNotificationParamsSchema,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  experimental_captureBridgeJsonRpcOutput as captureBridgeJsonRpcOutput,
  experimental_formatConformanceReport as formatConformanceReport,
  experimental_runBridgeConformance as runBridgeConformance,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import type { CapturedBridgeJsonRpcOutput } from "@get-bb/plugin-sdk/provider-bridge/testing";

const { forkClaudeSessionMock, queryMock } = vi.hoisted(() => ({
  forkClaudeSessionMock: vi.fn(),
  queryMock: vi.fn(),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: queryMock,
  createSdkMcpServer: vi.fn(() => ({})),
  tool: vi.fn((_name, _desc, _schema, handler) => handler),
}));

vi.mock("../vendor/claude-code/bridge/session-fork.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../vendor/claude-code/bridge/session-fork.js")>()),
  forkClaudeSession: forkClaudeSessionMock,
}));

import { createCorporateBridge } from "../src/bridge.js";
import { createBridgeFixture } from "./bridge-fixture.js";
let bridge: ReturnType<typeof createCorporateBridge>;
let fixture: Awaited<ReturnType<typeof createBridgeFixture>>;
function handleLine(line: string) { fixture.send(bridge, line); }

const ZERO_WORK_PROMPT_TEXT = "/clear";

function asSdkMessage(message: Record<string, unknown>): SDKMessage {
  return message as unknown as SDKMessage;
}

interface ScriptedClaudeQueryCall {
  prompt: AsyncIterable<SDKUserMessage>;
  options: { resume?: string; sessionId?: string; forkSession?: boolean };
}

let scriptedTurnCounter = 0;

function createScriptedClaudeQuery(
  call: ScriptedClaudeQueryCall,
  script?: (sessionId: string, prompt: SDKUserMessage) => AsyncIterable<SDKMessage>,
) {
  const sessionId =
    call.options.resume ?? call.options.sessionId ?? "scripted-session";
  const outputQueue: SDKMessage[] = [];
  let closed = false;
  let notify: (() => void) | null = null;
  const wake = (): void => {
    const pending = notify;
    notify = null;
    pending?.();
  };
  const push = (message: SDKMessage): void => {
    outputQueue.push(message);
    wake();
  };

  void (async () => {
    for await (const userMessage of call.prompt) {
      if (script) {
        for await (const message of script(sessionId, userMessage)) push(message);
        continue;
      }
      if (userMessage.message.content === ZERO_WORK_PROMPT_TEXT) {
        push(
          asSdkMessage({
            type: "result",
            subtype: "success",
            session_id: sessionId,
            is_error: false,
            usage: { input_tokens: 0, output_tokens: 0 },
            modelUsage: {},
          }),
        );
        continue;
      }
      scriptedTurnCounter += 1;
      const text = `hello from turn ${scriptedTurnCounter}`;
      push(
        asSdkMessage({
          type: "stream_event",
          session_id: sessionId,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text },
          },
        }),
      );
      push(
        asSdkMessage({
          type: "assistant",
          session_id: sessionId,
          uuid: `scripted-checkpoint-${scriptedTurnCounter}`,
          message: {
            id: `msg_${scriptedTurnCounter}`,
            role: "assistant",
            content: [{ type: "text", text }],
            usage: { input_tokens: 12, output_tokens: 5 },
          },
        }),
      );
      push(
        asSdkMessage({
          type: "result",
          subtype: "success",
          session_id: sessionId,
          is_error: false,
          usage: { input_tokens: 12, output_tokens: 5 },
          modelUsage: { "claude-sonnet-5": { contextWindow: 200_000 } },
        }),
      );
    }
    closed = true;
    wake();
  })().catch(() => {
    closed = true;
    wake();
  });

  const iterator: AsyncIterator<SDKMessage> = {
    next: async (): Promise<IteratorResult<SDKMessage>> => {
      for (;;) {
        const message = outputQueue.shift();
        if (message !== undefined) {
          return { value: message, done: false };
        }
        if (closed) {
          return { value: undefined, done: true };
        }
        await new Promise<void>((resolveTick) => {
          notify = resolveTick;
        });
      }
    },
    return: async (): Promise<IteratorResult<SDKMessage>> => {
      closed = true;
      wake();
      return { value: undefined, done: true };
    },
  };

  return {
    applyFlagSettings: vi.fn(async () => {}),
    close: vi.fn(() => {
      closed = true;
      wake();
    }),
    initializationResult: vi.fn(async () => ({ commands: [] })),
    interrupt: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setPermissionMode: vi.fn(async () => {}),
    [Symbol.asyncIterator]() {
      return iterator;
    },
  };
}

let output: CapturedBridgeJsonRpcOutput;
let workspaceDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  scriptedTurnCounter = 0;
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-claude-conformance-ws-"));
  queryMock.mockImplementation((call: ScriptedClaudeQueryCall) =>
    createScriptedClaudeQuery(call),
  );
  forkClaudeSessionMock.mockImplementation(
    (args: { sourceSessionId: string }) =>
      Promise.resolve(`${args.sourceSessionId}-fork`),
  );
  fixture = await createBridgeFixture("claude-code", workspaceDir);
  fixture.options.executable = process.execPath; // Scripted SDK never executes it; avoids requiring a real CLI in CI.
  bridge = createCorporateBridge();
  bridge.start?.({ pluginId: "litellm", dataDir: workspaceDir, tempDir: workspaceDir });
  output = captureBridgeJsonRpcOutput();
});

afterEach(async () => {
  await bridge.dispose();
  await fixture.close();
  output.restore();
  rmSync(workspaceDir, { recursive: true, force: true });
});

it("passes the canonical protocol suite against the scripted claude session", async () => {
  const report = await runBridgeConformance({
    transport: { send: handleLine, takeMessages: output.takeMessages },
    providerId: "litellm-claude-code",
    session: {
      cwd: workspaceDir,
      promptInput: [{ type: "text", text: "say hello", mentions: [] }],
      zeroWorkPromptInput: [
        { type: "text", text: ZERO_WORK_PROMPT_TEXT, mentions: [] },
      ],
    },
    timeoutMs: 10_000,
  });

  console.info(
    `claude-code bridge conformance:\n${formatConformanceReport(report)}`,
  );

  const statusById = Object.fromEntries(
    report.results.map((result) => [result.id, result.status]),
  );

  expect(statusById).toMatchObject({
    "rpc/unknown-method": "pass",
    "rpc/invalid-params": "pass",
    "rpc/non-json-ignored": "pass",
    "rpc/response-not-request": "pass",
    "handshake/initialize": "pass",
    "skills/configure-declared": "pass",
    "commands/list-declared": "pass",
    "session/start-identity": "pass",
    "session/start-identity-announced": "pass",
    "turn/lifecycle": "pass",
    "events/schema-valid": "pass",
    "item/opens-before-delta": "pass",
    "stop/release-not-interrupted": "pass",
    "session/resume-identity": "pass",
    "session/resume-id-uniqueness": "pass",
    "session/fork-identity": "pass",
    "session/fork-identity-announced": "pass",
    "turn/settles-without-activity": "pass",
  });

  expect(report.passed).toBe(true);
}, 60_000);

it("preserves context through empty SDK usage and publishes per-request streaming usage", async () => {
  const report = (totalTokens: number, rawMaxTokens = 200_000) => ({
    categories: [{ name: "Messages", tokens: totalTokens }],
    totalTokens,
    rawMaxTokens,
    model: "test-model",
    isAutoCompactEnabled: false,
  });
  let resolveCompactionReport!: (snapshot: ReturnType<typeof report>) => void;
  const compactionReport = new Promise<ReturnType<typeof report>>((resolve) => {
    resolveCompactionReport = resolve;
  });
  const compactionProbeClosed = vi.fn();
  const reports = [report(25_753), null, compactionReport, report(1_040)];
  queryMock.mockImplementation((call: ScriptedClaudeQueryCall) => {
    if (call.options.forkSession) {
      const snapshot = reports.shift();
      return {
        close: snapshot === compactionReport ? compactionProbeClosed : vi.fn(),
        initializationResult: vi.fn(async () => ({ commands: [] })),
        getContextUsage: vi.fn(async () => snapshot),
      };
    }
    return createScriptedClaudeQuery(call, async function* (sessionId, prompt) {
      const frame = (data: Record<string, unknown>) =>
        asSdkMessage({ session_id: sessionId, ...data });
      const stream = (event: Record<string, unknown>) =>
        frame({ type: "stream_event", event });
      const start = (id: string, usage: Record<string, unknown>) =>
        stream({ type: "message_start", message: { id, usage } });
      const delta = (usage: Record<string, unknown>) =>
        stream({ type: "message_delta", usage });
      const assistant = (id: string, usage?: Record<string, unknown>) =>
        frame({
          type: "assistant",
          message: { id, content: [{ type: "text", text: id }], usage },
        });

      if (prompt.message.content === "measure") {
        yield start("late", { input_tokens: 0, cache_read_input_tokens: 0 });
        yield assistant("late", { input_tokens: 0, output_tokens: 5 });
        yield assistant("late");
        yield frame({
          type: "stream_event",
          parent_tool_use_id: "child",
          event: { type: "message_delta", usage: { input_tokens: 999_999 } },
        });
        yield delta({
          input_tokens: 1234,
          cache_creation_input_tokens: 2300,
          cache_read_input_tokens: 45_000,
        });
        yield start("sparse", {
          input_tokens: 1500,
          cache_creation_input_tokens: 2500,
        });
        yield delta({ input_tokens: null, cache_read_input_tokens: 45_000 });
        yield delta({ output_tokens: 25 });
        yield frame({ type: "system", subtype: "compact_boundary" });
        yield start("compacted", { input_tokens: 0 });
        yield assistant("compacted", { output_tokens: 1 });
        await vi.waitFor(() => expect(deltas()).toContainEqual(expect.objectContaining({
          kind: "item.textClose", text: "compacted",
        })));
        resolveCompactionReport(report(99_000, 220_000));
        await vi.waitFor(() => expect(compactionProbeClosed).toHaveBeenCalled());
        yield delta({ cache_read_input_tokens: 900 });
        yield assistant("fallback", { input_tokens: 1000 });
      }
      if (prompt.message.content === "reset") {
        yield assistant("before-reset", { input_tokens: 1500 });
        yield frame({ type: "conversation_reset" });
      }
      yield frame({
        type: "result",
        subtype: "success",
        is_error: false,
        ...(prompt.message.content === "measure"
          ? { usage: { input_tokens: 180_000, output_tokens: 35 } }
          : {}),
        modelUsage: { "test-model": { contextWindow: 210_000 } },
      });
    });
  });

  const threadId = "thr_context_usage";
  const options = {
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
  };
  handleLine(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "thread/start",
    params: { threadId, cwd: workspaceDir, instructionMode: "append", options },
  }));
  const started = await vi.waitFor(() => {
    const response = output.messages.find((message) => message.id === 1);
    expect(response?.result).toHaveProperty("providerThreadId");
    return response!.result as { providerThreadId: string };
  });
  function deltas() {
    return output.messages
      .filter((message) => message.method === THREAD_DELTA_NOTIFICATION_METHOD)
      .flatMap((message) => threadDeltaNotificationParamsSchema.parse(message.params).deltas);
  }
  const startTurn = (id: number, prompt: string) => handleLine(JSON.stringify({
    jsonrpc: "2.0", id, method: "turn/start",
    params: {
      threadId,
      providerThreadId: started.providerThreadId,
      clientRequestId: `creq_aaaaaaaaa${id}`,
      input: [{ type: "text", text: prompt, mentions: [] }],
      options,
    },
  }));

  startTurn(2, "seed");
  await vi.waitFor(() => expect(deltas()).toContainEqual(expect.objectContaining({
    kind: "contextWindow", used: 25_753, snapshot: expect.any(Object),
  })));

  const beforeEmptyTurn = deltas().length;
  startTurn(3, "empty");
  await vi.waitFor(() => expect(deltas().slice(beforeEmptyTurn)).toContainEqual(
    expect.objectContaining({ kind: "turn.boundary", status: "completed" }),
  ));
  const emptyTurn = deltas().slice(beforeEmptyTurn);

  const beforeMeasuredTurn = deltas().length;
  startTurn(4, "measure");
  await vi.waitFor(() => expect(deltas()).toContainEqual(expect.objectContaining({
    kind: "contextWindow", used: 1_040, snapshot: expect.any(Object),
  })));
  const measured = deltas().slice(beforeMeasuredTurn);
  expect(measured.filter((entry) => entry.kind === "contextWindow").map((entry) => entry.used))
    .toEqual([48_534, 4000, 49_000, 900, 1000, 1000, 1_040]);
  expect(emptyTurn.filter((entry) => entry.kind === "contextWindow")).toEqual([]);
  const compaction = measured.findIndex((entry) => entry.kind === "context.compacted");
  expect(compaction).toBeGreaterThan(-1);
  expect(measured.slice(compaction).find((entry) => entry.kind === "contextWindow"))
    .toMatchObject({ used: 900, size: 220_000 });
  const completion = measured.findIndex((entry) => entry.kind === "turn.boundary");
  const snapshot = measured.findIndex((entry) => entry.kind === "contextWindow" && entry.snapshot);
  expect(completion).toBeGreaterThan(-1);
  expect(snapshot).toBeGreaterThan(completion);

  const beforeReset = deltas().length;
  startTurn(5, "reset");
  await vi.waitFor(() => expect(deltas().slice(beforeReset)).toContainEqual(
    expect.objectContaining({ kind: "turn.boundary", status: "completed" }),
  ));
  const reset = deltas().slice(beforeReset);
  expect(reset).toContainEqual({ kind: "context.cleared" });
  expect(reset.filter((entry) => entry.kind === "contextWindow").map((entry) => entry.used))
    .toEqual([1500]);
});
