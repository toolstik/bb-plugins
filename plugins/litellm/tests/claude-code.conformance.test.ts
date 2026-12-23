import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
import { corporateBaseUrl } from "../src/config.js";
import { corporateClaudeEnv } from "../src/runtime.js";
import { streamDiagnosticRecord, streamDiagnosticsExtension } from "../src/stream-diagnostics-contract.js";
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
  options: { resume?: string; sessionId?: string; forkSession?: boolean; env?: Record<string, string> };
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

it("switches from Sonnet high to the on-prem Messages effort choices", async () => {
  const model = "00 Local - On-Prem (private)";
  const sonnet = "02 Coding - Anthropic - Claude Sonnet 5";
  fixture.options.baseUrl = corporateBaseUrl;
  const realFetch = globalThis.fetch;
  const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === corporateBaseUrl) {
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: model }, { id: sonnet }] });
      if (url.pathname === "/model/info") return new Response(null, { status: 404 });
      expect(["/v1/messages", "/v1/messages/count_tokens", "/v1/responses"]).toContain(url.pathname);
      return new Response(init?.body, { headers: { "content-type": "application/json" } });
    }
    expect(url.hostname).toBe("127.0.0.1");
    return realFetch(input, init);
  });
  try {
    const threadId = "thr_abcdefghij";
    const options = { permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
    handleLine(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "model/list", params: { cwd: workspaceDir },
    }));
    await vi.waitFor(() => expect(output.messages.find(message => message.id === 1)?.result).toMatchObject({
      models: [
        {
          model, reasoningDiscovery: "known", defaultReasoningEffort: "effort-xhigh",
          supportedReasoningEfforts: [
            ...["low", "medium"].map(level => ({
              reasoningEffort: "effort-" + level, description: expect.stringContaining("reasoning_effort = " + level),
            })),
            { reasoningEffort: "effort-xhigh", description: expect.stringContaining("по умолчанию на шлюзе") },
          ],
        },
        {
          model: sonnet, reasoningDiscovery: "known",
          supportedReasoningEfforts: expect.arrayContaining([{ reasoningEffort: "effort-high", description: expect.any(String) }]),
        },
      ],
    }));
    handleLine(JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "thread/start",
      params: { threadId, cwd: workspaceDir, instructionMode: "append", options: { ...options, model: sonnet } },
    }));
    const { providerThreadId } = await vi.waitFor(() => {
      const response = output.messages.find(message => message.id === 2);
      expect(response?.result).toHaveProperty("providerThreadId");
      return response!.result as { providerThreadId: string };
    });
    let turnId = 2;
    async function turn(selectedModel: string, reasoningLevel?: string) {
      const id = ++turnId;
      const before = output.messages.length;
      handleLine(JSON.stringify({
        jsonrpc: "2.0", id, method: "turn/start",
        params: {
          threadId, providerThreadId, clientRequestId: `creq_aaaaaaaaa${id.toString(32)}`,
          input: [{ type: "text", text: "test", mentions: [] }], options: { ...options, model: selectedModel, reasoningLevel },
        },
      }));
      await vi.waitFor(() => {
        expect(output.messages.find(message => message.id === id)).toMatchObject({ result: { threadId } });
        const deltas = output.messages.slice(before).filter(message => message.method === THREAD_DELTA_NOTIFICATION_METHOD)
          .flatMap(message => threadDeltaNotificationParamsSchema.parse(message.params).deltas);
        expect(deltas).toContainEqual(expect.objectContaining({ kind: "turn.boundary", status: "completed" }));
      });
    }
    await turn(sonnet, "effort-high");
    const env = (queryMock.mock.calls[0]![0] as ScriptedClaudeQueryCall).options.env!;
    const format = { type: "json_schema", schema: { type: "object" } };
    const payload = { model, messages: [{ role: "user", content: "hello" }], output_config: { format } };
    const adaptive = { ...payload, thinking: { type: "adaptive" } };
    async function send(path: string, body: object) {
      const response = await fetch(env.ANTHROPIC_BASE_URL + path, {
        method: "POST", headers: { "x-api-key": env.ANTHROPIC_AUTH_TOKEN! }, body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return response.json();
    }
    const withEffort = (request: typeof payload, effort: string) => ({ ...request, output_config: { effort, format } });
    const sonnetRequest = withEffort({ ...adaptive, model: sonnet }, "low");
    expect(await send("/v1/messages", sonnetRequest)).toEqual({ ...adaptive, model: sonnet, reasoning: { effort: "high" } });

    await turn(model, "effort-high");
    expect(await send("/v1/messages", { ...withEffort(adaptive, "low"), reasoning_effort: "medium" })).toEqual(payload);
    for (const effort of ["low", "medium"]) {
      await turn(model, "effort-" + effort);
      const request = { ...withEffort(adaptive, "low"), reasoning_effort: "medium" };
      expect(await send("/v1/messages", request)).toEqual({ ...payload, reasoning_effort: effort });
    }
    await turn(model, "effort-xhigh");
    expect(await send("/v1/messages", { ...withEffort(adaptive, "low"), reasoning_effort: "medium" })).toEqual(payload);
    const high = withEffort(adaptive, "high");
    expect(await send("/v1/messages/count_tokens", high)).toEqual(high);
    expect(await send("/v1/responses", high)).toEqual(high);

    await turn(model, "effort-default");
    expect(await send("/v1/messages", withEffort(adaptive, "low"))).toEqual(payload);
    await turn(model, "medium");
    expect(await send("/v1/messages", withEffort(adaptive, "low"))).toEqual({ ...payload, reasoning_effort: "low" });
    await turn(model);
    expect(await send("/v1/messages", adaptive)).toEqual(payload);
    expect(await send("/v1/messages", payload)).toEqual(payload);
    for (const effort of ["low", "medium"]) {
      const expected = { ...payload, reasoning_effort: effort };
      expect(await send("/v1/messages", { ...withEffort(adaptive, effort), reasoning_effort: "medium" })).toEqual(expected);
      expect(await send("/v1/messages", { ...adaptive, reasoning_effort: effort })).toEqual(expected);
    }
    expect(await send("/v1/messages", { ...withEffort(adaptive, "xhigh"), reasoning_effort: "medium" })).toEqual(payload);
    expect(await send("/v1/messages", { ...adaptive, reasoning_effort: "xhigh" })).toEqual(payload);
    expect(await send("/v1/messages", high)).toEqual(payload);
    expect(await send("/v1/messages", { ...high, reasoning_effort: "low" })).toEqual(payload);
    expect(await send("/v1/messages", { ...adaptive, reasoning_effort: "high" })).toEqual(payload);
    const enabled = { ...withEffort(payload, "low"), thinking: { type: "enabled", budget_tokens: 4096 } };
    expect(await send("/v1/messages", enabled)).toEqual({ ...payload, thinking: enabled.thinking, reasoning_effort: "low" });
    expect(await send("/v1/messages", { ...payload, reasoning_effort: "low" })).toEqual({ ...payload, reasoning_effort: "low" });
    const otherModel = { ...high, model: "another-model" };
    expect(await send("/v1/messages", otherModel)).toEqual(otherModel);
  } finally {
    upstream.mockRestore();
  }
});

it("shows a safe Messages failure in the Claude turn with diagnostics off", async () => {
  fixture.serveMessages((_req, res) => {
    res.writeHead(400, { "content-type": "application/json", "request-id": "req_01ClaudeFailure" }).end(JSON.stringify({
      type: "error",
      error: { type: "invalid_request_error", message: "litellm.UnsupportedParamsError: openai does not support parameters: ['thinking'], model=conformance-only-key" },
    }));
  });
  queryMock.mockImplementation((call: ScriptedClaudeQueryCall) =>
    createScriptedClaudeQuery(call, async function* (sessionId) {
      const env = call.options.env!;
      const response = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, {
        method: "POST", headers: { "x-api-key": env.ANTHROPIC_AUTH_TOKEN! }, body: '{"model":"test-model"}',
      });
      const body = await response.json();
      yield asSdkMessage({
        type: "result", subtype: "error_during_execution", session_id: sessionId,
        is_error: true, api_error_status: response.status, errors: [body.error.message],
      });
    }),
  );

  const threadId = "thr_abcdefghij";
  const options = { permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
  handleLine(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "thread/start",
    params: { threadId, cwd: workspaceDir, instructionMode: "append", options },
  }));
  const { providerThreadId } = await vi.waitFor(() => {
    const response = output.messages.find(message => message.id === 1);
    expect(response?.result).toHaveProperty("providerThreadId");
    return response!.result as { providerThreadId: string };
  });
  handleLine(JSON.stringify({
    jsonrpc: "2.0", id: 2, method: "turn/start",
    params: { threadId, providerThreadId, clientRequestId: "creq_aaaaaaaaa2", input: [{ type: "text", text: "test", mentions: [] }], options },
  }));
  await vi.waitFor(() => {
    const deltas = output.messages.filter(message => message.method === THREAD_DELTA_NOTIFICATION_METHOD)
      .flatMap(message => threadDeltaNotificationParamsSchema.parse(message.params).deltas);
    expect(deltas).toContainEqual(expect.objectContaining({ kind: "turn.boundary", status: "failed" }));
    const error = deltas.find(delta => delta.kind === "provider.error");
    expect(error).toMatchObject({
      detail: expect.stringContaining("Request fields thinking. Gateway request ID req_01ClaudeFailure."),
      errorInfo: { httpStatusCode: 400 },
    });
    expect(JSON.stringify(error)).not.toContain("conformance-only-key");
    expect(deltas).not.toContainEqual(expect.objectContaining({ kind: "extension.state", extensionKind: streamDiagnosticsExtension }));
  });
});

it("captures only opted-in scoped Claude requests without changing streaming bytes or recording payload text", async () => {
  const threadId = "thr_abcdefghij";
  const toolId = "toolu_01MatchedToolId";
  const unmatchedId = "toolu_01UnmatchedId";
  const command = "private command data";
  const explanation = "private classifier explanation";
  const text = "private model output 🔒";
  const frame = (payload: object) => `data: ${JSON.stringify(payload)}\r\n\r\n`;
  const toolStart = frame({ type: "content_block_start", content_block: { type: "tool_use", id: toolId, name: "Bash", input: { command } } });
  const terminal = frame({ type: "message_delta", delta: { stop_reason: "tool_use" } }) + frame({ type: "message_stop" });
  const result = { type: "dangerous_tool_use", status: { type: "available", tool_uses: {
    [toolId]: { type: "evaluated", outcome: "not_flagged", explanation },
    [unmatchedId]: { type: "evaluated", outcome: "flagged", explanation },
  } } };
  const validStream = Buffer.from(toolStart
    + frame({ type: "content_block_delta", delta: { type: "text_delta", text } })
    + `event: message_delta\r\ndata: {"type":"message_delta",\r\ndata: "delta":{"safeguard_results":${JSON.stringify([result])}}}\r\n\r\n`
    + terminal);
  const unfinished = Buffer.from(toolStart + terminal.slice(0, -2));
  const oversized = Buffer.from("data: " + "x".repeat(100_000) + "\n\ndata: {invalid}\n\n" + toolStart + terminal);
  const streamError = Buffer.from(frame({ type: "error", error: { type: "overloaded_error", message: explanation } }));
  const requestBody = JSON.stringify({ model: "test-model", stream: true, safeguards: [{ type: "dangerous_tool_use", explanation }], messages: [{ role: "user", content: command }] });
  const received: Buffer[] = [];
  const finishUpstream = Promise.withResolvers<void>();
  const split = validStream.indexOf(13) + 1;
  fixture.serveMessages((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      received.push(Buffer.concat(chunks));
      if (req.url?.endsWith("?error")) {
        res.writeHead(429, { "x-litellm-call-id": "c86e6680-8b9f-44ef-86d0-b4ef083e1a84", "x-request-id": "req_01RateLimited" }).end(explanation);
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "x-litellm-version": "1.108.12",
        "request-id": "req_01RequestId",
        "x-request-id": "sk-private-invalid-header",
      });
      if (req.url?.endsWith("?paused")) {
        res.write(validStream.subarray(0, split));
        void finishUpstream.promise.then(() => res.end(validStream.subarray(split)));
      } else if (req.url?.endsWith("?unfinished")) res.end(unfinished);
      else if (req.url?.endsWith("?oversized")) res.end(oversized);
      else if (req.url?.endsWith("?no-result")) res.end(terminal);
      else if (req.url?.endsWith("?stream-error")) res.end(streamError);
      else res.end(validStream);
    });
  });

  const options = { permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
  function send(id: number, method: string, params: object) {
    handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params: { threadId, ...params } }));
  }
  send(1, "thread/start", { cwd: workspaceDir, instructionMode: "append", options });
  const providerThreadId = await vi.waitFor(() => {
    const response = output.messages.find(message => message.id === 1);
    expect(response?.result).toHaveProperty("providerThreadId");
    return (response!.result as { providerThreadId: string }).providerThreadId;
  });
  async function turn(id: number, streamDiagnostics?: boolean, restoreStreamDiagnostics = false) {
    send(id, "turn/start", { providerThreadId, clientRequestId: `creq_aaaaaaaaa${id}`,
      input: [{ type: "text", text: "diagnostic test", mentions: [] }], options: { ...options,
        ...(streamDiagnostics !== undefined ? { sessionOptions: { "stream-diagnostics": streamDiagnostics } } : {}),
        ...(restoreStreamDiagnostics ? { providerOptions: { restoreStreamDiagnostics } } : {}),
      } });
    await vi.waitFor(() => expect(output.messages.find(message => message.id === id)?.result).toMatchObject({ threadId }));
  }
  function deltas() {
    return output.messages.filter(message => message.method === THREAD_DELTA_NOTIFICATION_METHOD)
      .map(message => threadDeltaNotificationParamsSchema.parse(message.params))
      .filter(params => params.threadId === threadId)
      .flatMap(params => params.deltas);
  }
  function diagnostics() {
    return deltas().flatMap(delta => delta.kind === "extension.state" && delta.extensionKind === streamDiagnosticsExtension
      ? [streamDiagnosticRecord.parse(delta.payload)] : []);
  }
  function reportedChoices() {
    return deltas().flatMap(delta => delta.kind === "extension.state" && delta.extensionKind === "bb/session-options" ? [delta.payload] : []);
  }
  function choice(value: boolean) {
    return { options: [{ id: "stream-diagnostics", label: "Диагностика HTTP-потока", type: "boolean", value }] };
  }
  await turn(2);
  expect(reportedChoices()).toEqual([choice(false)]);
  let env = (queryMock.mock.calls[0]![0] as ScriptedClaudeQueryCall).options.env!;
  const sendHttp = (path: string, token = env.ANTHROPIC_AUTH_TOKEN) => fetch(env.ANTHROPIC_BASE_URL + path, {
    method: "POST",
    headers: { "x-api-key": token!, "anthropic-version": "2023-06-01", "anthropic-beta": "dangerous-tool-use-2026-09-03,other" },
    body: requestBody,
  });
  async function expectWire(response: Response, bytes: Buffer) {
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
  }
  await expectWire(await sendHttp("/v1/messages"), validStream);
  expect(diagnostics()).toEqual([]);

  await turn(3, true);
  expect(reportedChoices()).toEqual([choice(false), choice(true)]);
  const other = corporateClaudeEnv(undefined, "thr_bcdefghijk").ANTHROPIC_AUTH_TOKEN;
  await expectWire(await sendHttp("/v1/messages", other), validStream);
  await expectWire(await sendHttp("/v1/messages", corporateClaudeEnv().ANTHROPIC_AUTH_TOKEN), validStream);
  await expectWire(await sendHttp("/v1/messages/count_tokens"), validStream);
  expect((await sendHttp("/v1/messages", "invalid")).status).toBe(401);
  expect(diagnostics()).toEqual([]);

  const reader = (await sendHttp("/v1/messages?paused")).body!.getReader();
  const chunks: Buffer[] = [];
  try {
    const { value } = await reader.read();
    expect(value?.byteLength).toBeGreaterThan(0);
    chunks.push(Buffer.from(value!));
    expect(diagnostics()).toEqual([]);
  } finally {
    finishUpstream.resolve();
  }
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  expect(Buffer.concat(chunks).equals(validStream)).toBe(true);
  expect(received.every(body => body.equals(Buffer.from(requestBody)))).toBe(true);

  const [record] = await vi.waitFor(() => {
    const records = diagnostics();
    expect(records).toHaveLength(1);
    return records;
  });
  expect(record).toMatchObject({
    model: "test-model", anthropicVersion: "2023-06-01", gatewayVersion: "1.108.12", requestIds: { "request-id": "req_01RequestId" },
    betaRequested: true, safeguardBetaRequested: true, safeguardsRequested: true, httpStatus: 200, upstreamStatus: 200,
    result: "complete", messageDelta: true, messageStop: true, safeguards: "available", captureLimited: false,
    tools: [{ id: toolId, verdict: { status: "evaluated", outcome: "not_flagged" } }], toolsWithoutVerdict: [],
    headersMs: expect.any(Number), firstByteMs: expect.any(Number), terminalDeltaMs: expect.any(Number), messageStopMs: expect.any(Number),
    httpDump: { status: "saved", complete: true, limited: false },
  });
  const serialized = JSON.stringify(record);
  for (const value of [command, text, explanation, "Bash", unmatchedId, "sk-private-invalid-header", env.ANTHROPIC_AUTH_TOKEN!, "conformance-only-key"]) {
    expect(serialized).not.toContain(value);
  }

  await expectWire(await sendHttp("/v1/messages?unfinished"), unfinished);
  await expectWire(await sendHttp("/v1/messages?oversized"), oversized);
  await expectWire(await sendHttp("/v1/messages?no-result"), Buffer.from(terminal));
  await expectWire(await sendHttp("/v1/messages?stream-error"), streamError);
  const failed = await sendHttp("/v1/messages?error");
  expect(failed.status).toBe(429);
  expect(await failed.text()).not.toContain(explanation);
  await vi.waitFor(() => expect(diagnostics()).toHaveLength(6));
  const records = diagnostics();
  expect(new Set(records.map(row => row.id)).size).toBe(6);
  expect(records.slice(1)).toMatchObject([
    { result: "incomplete_stream", messageDelta: true, messageStop: false, safeguards: "incomplete", toolsWithoutVerdict: [toolId] },
    { result: "complete", captureLimited: true, safeguards: "incomplete", toolsWithoutVerdict: [toolId] },
    { result: "complete", safeguards: "no_result", tools: [] },
    { result: "stream_error", streamError: "overloaded_error", safeguards: "incomplete" },
    { result: "http_error", safeguards: "not_observed", httpStatus: 429, requestIds: { "x-litellm-call-id": "c86e6680-8b9f-44ef-86d0-b4ef083e1a84", "x-request-id": "req_01RateLimited" }, httpDump: { status: "saved", complete: true, limited: false } },
  ]);
  expect(JSON.stringify(records)).not.toContain(explanation);
  for (const [row, content] of [[records[0], text], [records[5], explanation]] as const) {
    const dump = row?.httpDump;
    if (dump?.status !== "saved") throw new Error("Expected a saved HTTP dump");
    if (process.platform !== "win32") expect(statSync(dump.path).mode & 0o777).toBe(0o600);
    const file = readFileSync(dump.path, "utf8");
    expect(file).toContain(command);
    expect(file).toContain(content);
    expect(file).not.toContain("conformance-only-key");
    expect(file).not.toContain(env.ANTHROPIC_AUTH_TOKEN!);
  }

  await turn(4);
  await expectWire(await sendHttp("/v1/messages"), validStream);
  await vi.waitFor(() => expect(diagnostics()).toHaveLength(7));
  expect(reportedChoices()).toEqual([choice(false), choice(true)]);
  const residentQueries = () => queryMock.mock.calls.filter(([call]) => !(call as ScriptedClaudeQueryCall).options.forkSession);
  expect(residentQueries()).toHaveLength(1);

  await bridge.dispose();
  bridge = createCorporateBridge();
  bridge.start?.({ pluginId: "litellm", dataDir: workspaceDir, tempDir: workspaceDir });
  send(5, "thread/resume", { providerThreadId, cwd: workspaceDir, instructionMode: "append",
    options: { ...options, providerOptions: { restoreStreamDiagnostics: true } } });
  await vi.waitFor(() => expect(output.messages.find(message => message.id === 5)?.result).toMatchObject({ providerThreadId }));
  env = (residentQueries().at(-1)![0] as ScriptedClaudeQueryCall).options.env!;
  await expectWire(await sendHttp("/v1/messages"), validStream);
  expect(diagnostics()).toHaveLength(7);
  await turn(6);
  await expectWire(await sendHttp("/v1/messages"), validStream);
  await vi.waitFor(() => expect(diagnostics()).toHaveLength(8));
  expect(reportedChoices()).toEqual([choice(false), choice(true), choice(true)]);

  // The next off selection wins over a restore hint for the previously applied state.
  await turn(7, false, true);
  await expectWire(await sendHttp("/v1/messages"), validStream);
  await turn(8);
  await expectWire(await sendHttp("/v1/messages"), validStream);
  expect(diagnostics()).toHaveLength(8);
  expect(reportedChoices()).toEqual([choice(false), choice(true), choice(true), choice(false)]);
  expect(residentQueries()).toHaveLength(2);
});
