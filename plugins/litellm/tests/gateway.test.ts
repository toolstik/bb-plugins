import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reasoningSelection } from "../src/effort.js";
import { GatewayProxy } from "../src/proxy.js";
import { parseOptions, normalizedBaseUrl } from "../src/config.js";
import { parseCredentialFile, readCredential } from "../src/credentials.js";
import { CatalogClient, parseCatalog } from "../src/catalog.js";
import { corporateCodexConfig, corporateCodexEnv, corporateCodexLaunch, corporateClaudeEnv, setGatewayProxy } from "../src/runtime.js";
import { streamDiagnosticRecord, type StreamDiagnosticRecord } from "../src/stream-diagnostics-contract.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function fixture(handler: Parameters<typeof createServer>[0]) {
  const dir = await mkdtemp(join(tmpdir(), "litellm-test-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, "credentials.env");
  await writeFile(keyFile, 'LITELLM_API_KEY="test-corporate-secret"\n', { mode: 0o600 });
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address() as { port: number };
  const options = parseOptions({ engine: "codex", keyFile, baseUrl: `http://127.0.0.1:${address.port}` });
  return { options, keyFile, dir, server };
}
describe("corporate gateway", () => {
  it("normalizes v1 and rejects insecure or credential-bearing upstream URLs", () => {
    expect(normalizedBaseUrl("https://llm.example/v1/")).toBe("https://llm.example");
    for (const url of ["http://example.com", "https://key@example.com", "https://example.com/?key=x"]) expect(() => normalizedBaseUrl(url)).toThrow();
  });
  it("requires a private credential file and rejects duplicate assignments without echoing values", async () => {
    expect(() => parseCredentialFile("LITELLM_API_KEY=secret\nLITELLM_API_KEY=other")).toThrow("exactly one");
    const { keyFile } = await fixture((_req, res) => res.end());
    expect(await readCredential(keyFile)).toBe("test-corporate-secret");
    await chmod(keyFile, 0o644);
    await expect(readCredential(keyFile)).rejects.toThrow("private");
  });
  it("uses the key for discovery, caches, refreshes after rotation and never calls health", async () => {
    const calls: string[] = [], auth: unknown[] = [];
    const { options, keyFile } = await fixture((req, res) => {
      calls.push(req.url!); auth.push(req.headers.authorization);
      if (req.url === "/model/info") { res.writeHead(403).end(); return; }
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "model-a" }, { id: "EmbeddingGemma" }] }));
    });
    const client = new CatalogClient();
    expect((await client.list(options)).models.map(x => x.id)).toEqual(["model-a"]);
    await client.list(options); expect(calls.sort()).toEqual(["/model/info", "/v1/models"]);
    await writeFile(keyFile, "LITELLM_API_KEY=rotated-secret\n"); await client.list(options);
    expect(auth).toEqual(["Bearer test-corporate-secret", "Bearer test-corporate-secret", "Bearer rotated-secret", "Bearer rotated-secret"]);
  });
  it("keeps display names, maps explicit aliases, filters non-chat models and scopes defaults", () => {
    const options = parseOptions({ engine: "codex", keyFile: "/tmp/key", modelAliases: { "Corporate GPT": "gpt-canonical" }, modelAllowlist: ["Corporate GPT"], defaultModel: "gpt-canonical" });
    const result = parseCatalog({ data: [{ id: "Corporate GPT" }, { id: "other" }, { id: "embed" }] }, options);
    expect(result.models).toHaveLength(1);
    expect(result.models[0]).toMatchObject({ id: "gpt-canonical", displayName: "Corporate GPT", isDefault: true, supportedReasoningEfforts: [] });
  });
  it("advertises the native HTTP diagnostics switch off by default only in the Claude catalog", () => {
    const options = parseOptions({ engine: "claude-code", keyFile: "/tmp/key" });
    const data = { data: [{ id: "model-a" }, { id: "model-b" }] };
    for (const model of parseCatalog(data, options).models) {
      expect(model.sessionOptions).toEqual([{ id: "stream-diagnostics", label: "Диагностика HTTP-потока", type: "boolean", value: false }]);
    }
    expect(parseCatalog(data, { ...options, engine: "codex" }).models.every(model => model.sessionOptions === undefined)).toBe(true);
  });
  it("discovers effort only for supported model deployments and keeps BB's legacy medium selection at gateway default", () => {
    const gpt = "Corporate GPT";
    const options = parseOptions({ engine: "codex", keyFile: "/tmp/key", modelAliases: { [gpt]: "gpt-6.1-sol" } });
    const data = { data: [{ id: gpt }, { id: "Unknown" }] };
    const deployment = { litellm_params: { model: "openai/gpt-6.1-sol" }, model_info: { supports_reasoning: true } };
    const limited = { ...deployment, model_info: { supports_max_reasoning_effort: false } };
    const catalog = parseCatalog(data, options, new Map([[gpt, [deployment, limited]]]));
    const model = catalog.models[0]!;
    expect(model.defaultReasoningEffort).toBe("effort-default");
    expect(model.supportedReasoningEfforts.map(level => level.reasoningEffort))
      .toEqual(["effort-default", "effort-low", "effort-medium", "effort-high", "effort-xhigh"]);
    expect(catalog.models[1]!.supportedReasoningEfforts).toEqual([]);
    expect(reasoningSelection(model.id, "medium", model.supportedReasoningEfforts, options)?.effort).toBeUndefined();
    expect(reasoningSelection(model.id, "effort-medium", model.supportedReasoningEfforts, options)?.effort).toBe("medium");
  });
  it("retains confirmed corporate effort profiles when deployment metadata is unavailable", () => {
    const sonnet = "02 Coding - Anthropic - Claude Sonnet 5";
    const gpt = "01 Top - OpenAI - GPT-6 Sol";
    const onPrem = "00 Local - On-Prem (private)";
    const data = { data: [{ id: sonnet }, { id: gpt }, { id: "Other Claude" }, { id: onPrem }] };
    const options = parseOptions({ engine: "claude-code", keyFile: "/tmp/key" });
    const models = parseCatalog(data, options).models;
    expect(models.map(model => model.supportedReasoningEfforts.length)).toEqual([6, 7, 0, 3]);
    expect(models.map(model => model.model)).toEqual([sonnet, gpt, "Other Claude", onPrem]);
    const otherGateway = parseCatalog(data, { ...options, baseUrl: "https://example.com" });
    expect(otherGateway.models.every(model => model.supportedReasoningEfforts.length === 0)).toBe(true);
    const codex = parseCatalog(data, { ...options, engine: "codex" });
    expect(codex.models.find(model => model.model === onPrem)?.supportedReasoningEfforts).toEqual([]);
    const disabled = { litellm_params: { model: "anthropic/claude-sonnet-5" }, model_info: { supports_reasoning: false } };
    const live = parseCatalog(data, options, new Map([[sonnet, [disabled]]]));
    expect(live.models[0]?.supportedReasoningEfforts).toEqual([]);
  });
  it("offers the same levels for Anthropic and OpenAI models through either agent", () => {
    const gpt = "Corporate GPT";
    const claude = "Corporate Claude";
    const data = { data: [{ id: gpt }, { id: claude }] };
    const info = new Map([
      [gpt, [{ litellm_params: { model: "openai/gpt-6-sol" } }]],
      [claude, [{ litellm_params: { model: "anthropic/claude-opus-5.5" } }]],
    ]);
    for (const engine of ["claude-code", "codex"] as const) {
      const options = parseOptions({ engine, keyFile: "/tmp/key" });
      const [gptModel, claudeModel] = parseCatalog(data, options, info).models;
      expect(gptModel?.supportedReasoningEfforts.map(level => level.reasoningEffort)).toEqual([
        "effort-default", "effort-none", "effort-low", "effort-medium", "effort-high", "effort-xhigh", "effort-max",
      ]);
      expect(claudeModel?.supportedReasoningEfforts.map(level => level.reasoningEffort)).toEqual([
        "effort-default", "effort-low", "effort-medium", "effort-high", "effort-xhigh", "effort-max",
      ]);
    }
  });
  it("sets the selected effort on both routes and isolates concurrent chats using the same model", async () => {
    const { options } = await fixture(async (_req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of _req) chunks.push(chunk);
      res.setHeader("content-type", "application/json");
      res.end(Buffer.concat(chunks));
    });
    const proxy = new GatewayProxy(options);
    await proxy.start();
    cleanup.push(() => proxy.close());
    setGatewayProxy(proxy);
    proxy.setReasoning("first", { model: "selected", effort: "max" });
    proxy.setReasoning("second", { model: "selected", effort: "low" });
    async function send(path: string, token: string, payload: object) {
      const response = await fetch(proxy.baseUrl + path, {
        method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(payload),
      });
      expect(response.status).toBe(200);
      return response.json();
    }
    const first = corporateClaudeEnv("selected", "first").ANTHROPIC_AUTH_TOKEN!;
    const second = corporateCodexEnv("second").LITELLM_BRIDGE_TOKEN!;
    const payload = { model: "selected", reasoning: { effort: "high", summary: "auto" } };
    const outputFormat = { type: "json_schema" };
    const [messages, responses] = await Promise.all([
      send("/v1/messages", first, { ...payload, output_config: { effort: "medium", format: outputFormat } }),
      send("/v1/responses", second, payload),
    ]);
    expect(messages).toEqual({ ...payload, reasoning: { effort: "max", summary: "auto" }, output_config: { format: outputFormat } });
    expect(responses).toEqual({ ...payload, reasoning: { effort: "low", summary: "auto" } });

    proxy.setReasoning("first", { model: "selected" });
    expect(await send("/v1/messages", first, { ...payload, output_config: { effort: "medium" } }))
      .toEqual({ model: "selected", reasoning: { summary: "auto" } });
    expect(await send("/v1/responses", first, { model: "selected", reasoning: { effort: "high" } }))
      .toEqual({ model: "selected" });
    const other = { ...payload, model: "other" };
    expect(await send("/v1/messages", first, other)).toEqual(other);
    expect(await send("/v1/messages/count_tokens", first, payload)).toEqual(payload);
    expect((await fetch(proxy.baseUrl + "/v1/models", { headers: { authorization: "Bearer " + first + "fake" } })).status).toBe(401);
  });
  it("rejects unauthenticated proxy access and streams both API formats with replaced auth", async () => {
    const requests: { url: string; auth: unknown; key: unknown; body: string }[] = [];
    const { options } = await fixture(async (req, res) => {
      let body = ""; for await (const chunk of req) body += chunk;
      requests.push({ url: req.url!, auth: req.headers.authorization, key: req.headers["x-api-key"], body });
      res.setHeader("content-type", "text/event-stream");
      res.write('data: {"delta":"hello"}\n\n');
      setTimeout(() => res.end('data: [DONE]\n\n'), 10);
    });
    const proxy = new GatewayProxy(options); await proxy.start(); cleanup.push(() => proxy.close());
    expect((await fetch(`${proxy.baseUrl}/v1/models`)).status).toBe(401);
    for (const path of ["/v1/messages", "/v1/responses"]) {
      const response = await fetch(proxy.baseUrl + path, { method: "POST", headers: { authorization: `Bearer ${proxy.token}` }, body: '{"model":"selected","stream":true}' });
      expect(response.status).toBe(200); expect(await response.text()).toContain("hello");
    }
    expect(requests.map(x => x.url)).toEqual(["/v1/messages", "/v1/responses"]);
    expect(requests.every(x => x.auth === "Bearer test-corporate-secret" && x.key === "test-corporate-secret" && x.body.includes("selected"))).toBe(true);
    setGatewayProxy(proxy);
    expect(JSON.stringify(corporateCodexConfig()) + JSON.stringify(corporateCodexLaunch({})) + JSON.stringify(corporateClaudeEnv("selected"))).not.toContain("test-corporate-secret");
    expect(corporateCodexConfig()["model_providers.corporate-litellm.requires_openai_auth"]).toBe(false);
    expect(corporateClaudeEnv("selected").ANTHROPIC_API_KEY).toBe("");
  });
  it("rejects arbitrary paths, sanitizes upstream errors, and fails closed after removing the key", async () => {
    const { options, keyFile } = await fixture((_req, res) => res.writeHead(429).end("test-corporate-secret echoed"));
    const proxy = new GatewayProxy(options); await proxy.start(); cleanup.push(() => proxy.close());
    const headers = { authorization: `Bearer ${proxy.token}` };
    expect((await fetch(`${proxy.baseUrl}/health`, { headers })).status).toBe(404);
    const error = await fetch(`${proxy.baseUrl}/v1/models`, { headers });
    expect(error.status).toBe(429); expect(await error.text()).not.toContain("test-corporate-secret");
    await rm(keyFile);
    expect((await fetch(`${proxy.baseUrl}/v1/models`, { headers })).status).toBe(502);
  });
  it.each([
    {
      upstream: { type: "error", error: { type: "invalid_request_error", message: "litellm.BadRequestError: LLM Provider NOT provided. model=test-corporate-secret" } },
      expected: { category: "provider_not_configured" }, summary: "Check the model alias and upstream provider mapping.",
    },
    {
      upstream: { type: "error", error: { type: "invalid_request_error", message: "Invalid model name passed in model=test-corporate-secret" } },
      expected: { category: "model_not_found" }, summary: "Check its LiteLLM model alias and deployment.",
    },
    {
      upstream: { error: { type: "None", code: "400", param: "output_config.effort", message: "litellm.UnsupportedParamsError: openai does not support parameters: ['thinking', 'private-field'], for model=test-corporate-secret" } },
      expected: { category: "unsupported_parameter", parameters: ["output_config.effort", "thinking"] }, summary: "Request fields output_config.effort, thinking.",
    },
    {
      upstream: { type: "error", error: { type: "invalid_request_error", message: "max_tokens is required. Input: test-corporate-secret" } },
      expected: { category: "missing_parameter", parameters: ["max_tokens"] }, summary: "Request fields max_tokens.",
    },
    {
      upstream: { detail: [{ type: "missing", loc: ["header", "anthropic-version"], input: "test-corporate-secret" }] },
      expected: { category: "missing_parameter", parameters: ["anthropic-version"] }, summary: "Request fields anthropic-version.",
    },
    {
      upstream: { error: { type: "invalid_request_error", code: "context_length_exceeded", param: "private-field", message: "test-corporate-secret" } },
      expected: { category: "context_length_exceeded" }, summary: "Shorten the input",
    },
  ])("reports only recognized Claude HTTP error metadata ($expected.category)", async ({ upstream, expected, summary }) => {
    const { options } = await fixture((_req, res) => {
      res.writeHead(400, {
        "content-type": "application/json; charset=utf-8",
        "x-litellm-call-id": "req_test-corporate-secret",
        "request-id": "req_01SafeRequest",
      }).end(JSON.stringify(upstream));
    });
    const records: StreamDiagnosticRecord[] = [];
    const proxy = new GatewayProxy({ ...options, engine: "claude-code" }, (_threadId, record) => records.push(streamDiagnosticRecord.parse(record)));
    await proxy.start();
    cleanup.push(() => proxy.close());
    const threadId = "thr_abcdefghij";
    proxy.setStreamDiagnostics(threadId, true);
    const headers = { "x-api-key": proxy.tokenForThread(threadId) };
    const response = await fetch(proxy.baseUrl + "/v1/messages", { method: "POST", headers });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.type).toBe("gateway_error");
    expect(body.error.message).toContain(summary);
    expect(body.error.message).toContain("Gateway request ID req_01SafeRequest.");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ result: "http_error", httpStatus: 400, upstreamStatus: 400 });
    expect(records[0]?.upstreamError).toEqual(expected);
    expect(records[0]?.httpDump).toBeUndefined();
    expect(records[0]?.requestIds).toEqual({ "request-id": "req_01SafeRequest" });
    expect(JSON.stringify([body, records])).not.toMatch(/test-corporate-secret|private-field/);

    const other = await fetch(proxy.baseUrl + "/v1/responses", { method: "POST", headers });
    expect(other.status).toBe(400);
    expect(await other.json()).toEqual({ error: { type: "gateway_error", message: "Corporate LiteLLM returned HTTP 400." } });
    expect(records).toHaveLength(1);
  });
  it("records a dump write failure without changing the Messages response", async () => {
    const { options, keyFile } = await fixture((_req, res) => res.writeHead(200).end("visible response"));
    const records: StreamDiagnosticRecord[] = [];
    const proxy = new GatewayProxy({ ...options, engine: "claude-code" }, (_threadId, record) => records.push(record), keyFile);
    await proxy.start();
    cleanup.push(() => proxy.close());
    const threadId = "thr_abcdefghij";
    proxy.setStreamDiagnostics(threadId, true);
    const response = await fetch(proxy.baseUrl + "/v1/messages", { method: "POST", headers: { "x-api-key": proxy.tokenForThread(threadId) } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("visible response");
    await proxy.close();
    expect(records).toHaveLength(1);
    expect(records[0]?.httpDump).toEqual({ status: "failed" });
  });
  it.each(["unknown", "malformed", "oversized", "stalled"] as const)("keeps the upstream status on a %s error body", async mode => {
    const { options, dir, server } = await fixture((_req, res) => {
      res.writeHead(422, {
        "content-type": "application/json",
        "request-id": "req_01SafeFallback",
        "x-request-id": "Bearer other-private-secret",
      });
      if (mode === "unknown") res.end(JSON.stringify({ error: { code: "constructor", type: "private-type", message: "echoed: max_tokens is required", param: "max_tokens" } }));
      if (mode === "malformed") res.end('{"error":{"code":"model_not_found"}');
      if (mode === "oversized") {
        res.write(JSON.stringify({ error: { code: "model_not_found" } }));
        res.end(" ".repeat(16 * 1024));
      }
      if (mode === "stalled") res.write(JSON.stringify({ error: { code: "model_not_found", message: "echoed test-corporate-secret" } }));
    });
    const records: StreamDiagnosticRecord[] = [];
    const proxy = new GatewayProxy(
      { ...options, engine: "claude-code" }, (_threadId, record) => records.push(record), mode === "stalled" ? dir : undefined,
    );
    await proxy.start();
    cleanup.push(() => proxy.close());
    const threadId = "thr_abcdefghij";
    proxy.setStreamDiagnostics(threadId, true);
    const response = await fetch(proxy.baseUrl + "/v1/messages", {
      method: "POST", headers: { "x-api-key": proxy.tokenForThread(threadId) }, signal: AbortSignal.timeout(3_000),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: { type: "gateway_error", message: "Corporate LiteLLM returned HTTP 422. Gateway request ID req_01SafeFallback." },
    });
    if (mode === "stalled") {
      expect(records).toHaveLength(0);
      server.closeAllConnections();
      await proxy.close();
      const dump = records[0]?.httpDump;
      expect(dump).toMatchObject({ status: "saved", complete: false, limited: false });
      if (dump?.status !== "saved") throw new Error("Expected a saved HTTP dump");
      const file = JSON.parse(await readFile(dump.path, "utf8"));
      expect(file.response.status).toBe(422);
      expect(file.response.body).toContain("echoed [REDACTED]");
      expect(file.response.body).not.toContain("test-corporate-secret");
    }
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ result: "http_error", httpStatus: 422, upstreamStatus: 422 });
    expect(records[0]?.upstreamError).toBeUndefined();
    expect(records[0]?.requestIds).toEqual({ "request-id": "req_01SafeFallback" });
  });
  it("keeps delivering responses when the diagnostics recorder fails", async () => {
    const stream = 'data: {"type":"message_stop"}\n\n';
    const { options } = await fixture((_req, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(stream));
    let attempted = false;
    const proxy = new GatewayProxy({ ...options, engine: "claude-code" }, () => {
      attempted = true;
      throw new Error("recording unavailable");
    });
    await proxy.start();
    cleanup.push(() => proxy.close());
    const threadId = "thr_abcdefghij";
    proxy.setStreamDiagnostics(threadId, true);
    const response = await fetch(proxy.baseUrl + "/v1/messages", { method: "POST", headers: { "x-api-key": proxy.tokenForThread(threadId) } });
    expect(await response.text()).toBe(stream);
    expect(attempted).toBe(true);
  });
});
