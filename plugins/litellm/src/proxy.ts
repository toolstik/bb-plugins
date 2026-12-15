import { createServer, type Server } from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { GatewayOptions } from "./config.js";
import { readCredential } from "./credentials.js";
import { bbThreadId, type StreamDiagnosticRecord } from "./stream-diagnostics-contract.js";
import { StreamDiagnostics } from "./stream-diagnostics.js";

import { applyReasoning, type ReasoningSelection } from "./effort.js";

function tokensEqual(left: string, right: string): boolean {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

const allowed = new Set(["/v1/messages", "/v1/messages/count_tokens", "/v1/responses", "/v1/responses/compact", "/v1/chat/completions", "/v1/models"]);

function observe<T>(action: () => T): T | undefined {
  try { return action(); } catch { return undefined; }
}

export class GatewayProxy {
  readonly token = randomBytes(32).toString("hex");
  private server: Server | undefined;
  private controllers = new Set<AbortController>();
  private reasoning = new Map<string, ReasoningSelection>();
  private diagnostics = new Map<string, { model?: string }>();
  baseUrl = "";
  constructor(readonly options: GatewayOptions, private readonly recordDiagnostics?: (threadId: string, record: StreamDiagnosticRecord) => void) {}
  tokenForThread(threadId?: string | null): string {
    if (!threadId) return this.token;
    const scope = Buffer.from(threadId).toString("base64url");
    return scope + "." + createHmac("sha256", this.token).update(scope).digest("base64url");
  }
  setReasoning(threadId: string, selection: ReasoningSelection | undefined): void {
    if (selection) this.reasoning.set(threadId, selection);
    else this.reasoning.delete(threadId);
  }
  setStreamDiagnostics(threadId: string, enabled: boolean, model?: string): void {
    if (enabled && this.recordDiagnostics && this.options.engine === "claude-code" && bbThreadId.safeParse(threadId).success) {
      this.diagnostics.set(threadId, { model });
    } else this.diagnostics.delete(threadId);
  }
  async start(): Promise<void> {
    await readCredential(this.options.keyFile);
    this.server = createServer(async (req, res) => {
      const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? String(req.headers["x-api-key"] ?? "");
      const encodedScope = supplied.split(".", 1)[0]!;
      const threadId = supplied.includes(".") ? Buffer.from(encodedScope, "base64url").toString("utf8") : undefined;
      if (!tokensEqual(supplied, this.tokenForThread(threadId))) { res.writeHead(401).end(); return; }
      const selection = threadId ? this.reasoning.get(threadId) : undefined;
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!allowed.has(url.pathname) || !["GET", "POST"].includes(req.method ?? "")) { res.writeHead(404).end(); return; }
      if ((url.pathname === "/v1/models") !== (req.method === "GET")) { res.writeHead(405).end(); return; }
      const scope = threadId && req.method === "POST" && url.pathname === "/v1/messages" ? this.diagnostics.get(threadId) : undefined;
      const diagnostics = scope && observe(() => new StreamDiagnostics(req.headers));
      let failure: Parameters<StreamDiagnostics["finish"]>[1];
      let readingCredential = false;
      let timedOut = false;
      let clientAborted = false;
      let sourceFailed = false;
      const controller = new AbortController();
      this.controllers.add(controller);
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 15 * 60_000);
      res.on("close", () => {
        if (res.writableFinished) return;
        if (!sourceFailed && !controller.signal.aborted) clientAborted = true;
        controller.abort();
      });
      req.on("aborted", () => { clientAborted = true; controller.abort(); });
      try {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 32 * 1024 * 1024) { failure = "request_too_large"; res.writeHead(413).end(); return; }
          chunks.push(Buffer.from(chunk));
        }
        readingCredential = true;
        const key = await readCredential(this.options.keyFile);
        readingCredential = false;
        const headers = new Headers({ authorization: `Bearer ${key}`, "x-api-key": key, "content-type": "application/json" });
        for (const name of ["anthropic-version", "anthropic-beta", "accept", "openai-beta"]) {
          const value = req.headers[name];
          if (typeof value === "string") headers.set(name, value);
        }
        let body = chunks.length ? Buffer.concat(chunks) : undefined;
        if (body && selection) body = applyReasoning(body, url.pathname, selection);
        if (diagnostics) observe(() => diagnostics.request(body, scope?.model, selection));
        const upstream = await fetch(`${this.options.baseUrl}${url.pathname}${url.search}`, {
          method: req.method, headers, body, signal: controller.signal, redirect: "error",
        });
        if (diagnostics) observe(() => diagnostics.response(upstream, key));
        // Never relay arbitrary upstream error text: some gateways echo credentials.
        if (!upstream.ok) {
          failure = "http_error";
          await upstream.body?.cancel();
          res.writeHead(upstream.status, { "content-type": "application/json" }).end(JSON.stringify({ error: { type: "gateway_error", message: `Corporate LiteLLM returned HTTP ${upstream.status}.` } }));
          return;
        }
        const out: Record<string, string> = { "cache-control": "no-store" };
        for (const name of ["content-type", "retry-after", "request-id", "x-request-id"]) {
          const value = upstream.headers.get(name); if (value) out[name] = value;
        }
        res.writeHead(upstream.status, out);
        res.flushHeaders();
        if (upstream.body) {
          const source = Readable.fromWeb(upstream.body as never);
          if (diagnostics) {
            source.once("error", () => { if (!controller.signal.aborted) sourceFailed = true; });
            const tap = new Transform({ transform(chunk: Buffer, _encoding, callback) {
              observe(() => diagnostics.observe(chunk));
              callback(null, chunk);
            } });
            await pipeline(source, tap, res);
          } else await pipeline(source, res);
        } else res.end();
      } catch {
        failure ??= timedOut ? "timeout" : clientAborted ? "client_aborted" : readingCredential ? "credential_error" : "connection_error";
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Corporate LiteLLM connection failed. Check credentials, network and TLS." } }));
        else res.destroy();
      } finally {
        clearTimeout(timer);
        this.controllers.delete(controller);
        if (threadId && diagnostics) observe(() => this.recordDiagnostics?.(threadId, diagnostics.finish(res.headersSent ? res.statusCode : null, failure)));
      }
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => { this.server!.removeListener("error", reject); resolve(); });
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Cannot open LiteLLM loopback proxy.");
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }
  async close(): Promise<void> {
    this.reasoning.clear();
    this.diagnostics.clear();
    for (const controller of this.controllers) controller.abort();
    this.server?.closeAllConnections();
    await new Promise<void>(resolve => this.server ? this.server.close(() => resolve()) : resolve());
    this.server = undefined;
  }
}
