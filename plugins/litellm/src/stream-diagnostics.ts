import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { z } from "zod";
import type { ReasoningSelection } from "./effort.js";
import {
  anthropicVersion, diagnosticModel, diagnosticRequestId, diagnosticToolUseId,
  diagnosticVerdict, gatewayVersion, maxDiagnosticTools, safeguardStatus,
  stopReason, streamErrorType, type StreamDiagnosticRecord,
} from "./stream-diagnostics-contract.js";

const maxRequestBytes = 1024 * 1024;
const maxStreamBytes = 8 * 1024 * 1024;
const maxFrameBytes = 64 * 1024;
const correlationHeaders = ["x-litellm-call-id", "request-id", "x-request-id"] as const;
type Verdict = z.infer<typeof diagnosticVerdict>;
type Failure = Extract<StreamDiagnosticRecord["result"], "http_error" | "request_too_large" | "credential_error" | "connection_error" | "client_aborted" | "timeout">;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function validated<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function parseObject(json: string): Record<string, unknown> | undefined {
  try { return object(JSON.parse(json)); } catch { return undefined; }
}

export function readGatewayRequestIds(headers: Headers, secrets: string[]): StreamDiagnosticRecord["requestIds"] {
  const ids: StreamDiagnosticRecord["requestIds"] = {};
  for (const name of correlationHeaders) {
    const value = validated(diagnosticRequestId, headers.get(name));
    if (value && !secrets.some(secret => value.includes(secret))) ids[name] = value;
  }
  return ids;
}

export class StreamDiagnostics {
  private readonly startedAt = new Date().toISOString();
  private readonly start = performance.now();
  private readonly anthropicVersion?: string;
  private readonly betaRequested: boolean;
  private readonly safeguardBetaRequested: boolean;
  private requestIds: StreamDiagnosticRecord["requestIds"] = {};
  private readonly tools = new Map<string, Verdict | undefined>();
  private model?: string;
  private reasoningEffort?: StreamDiagnosticRecord["reasoningEffort"];
  private gatewayVersion?: string;
  private safeguardsRequested: boolean | null = null;
  private upstreamStatus?: number;
  private headersMs?: number;
  private firstByteMs?: number;
  private terminalDeltaMs?: number;
  private messageStopMs?: number;
  private messageDelta = false;
  private messageStop = false;
  private stopReason?: StreamDiagnosticRecord["stopReason"];
  private streamError?: StreamDiagnosticRecord["streamError"];
  private safeguardStatus?: z.infer<typeof safeguardStatus>;
  private streaming = false;
  private captureLimited = false;

  private frame?: Buffer;
  private frameBytes = 0;
  private lineBytes = 0;
  private skipLf = false;
  private streamBytes = 0;

  constructor(headers: IncomingHttpHeaders) {
    this.anthropicVersion = validated(anthropicVersion, headers["anthropic-version"]);
    const beta = headers["anthropic-beta"];
    this.betaRequested = typeof beta === "string" && beta.trim().length > 0;
    this.safeguardBetaRequested = typeof beta === "string" && beta.split(",").some(value => /^dangerous-tool-use-\d{4}-\d{2}-\d{2}$/u.test(value.trim()));
  }

  request(body: Buffer | undefined, model: string | undefined, selection: ReasoningSelection | undefined): void {
    if (!body || body.length > maxRequestBytes) return;
    const payload = parseObject(body.toString("utf8"));
    if (!payload) return;
    const safeguards = payload.safeguards;
    this.safeguardsRequested = Array.isArray(safeguards) ? safeguards.length > 0 : safeguards != null;
    if (payload.model !== model) return;
    this.model = validated(diagnosticModel, model);
    this.reasoningEffort = selection?.effort;
  }

  response(response: Response, requestIds: StreamDiagnosticRecord["requestIds"]): void {
    this.headersMs = this.elapsed();
    this.upstreamStatus = response.status;
    this.gatewayVersion = validated(gatewayVersion, response.headers.get("x-litellm-version"));
    this.requestIds = requestIds;
    this.streaming = response.ok && /^text\/event-stream(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "");
  }

  observe(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.firstByteMs ??= this.elapsed();
    if (!this.streaming || this.streamBytes >= maxStreamBytes) {
      if (this.streaming) this.captureLimited = true;
      return;
    }
    const length = Math.min(chunk.length, maxStreamBytes - this.streamBytes);
    this.streamBytes += length;
    if (length < chunk.length) this.captureLimited = true;

    // Latin-1 keeps byte offsets intact. Decode UTF-8 only after a complete frame.
    const bytes = chunk.toString("latin1", 0, length);
    let offset = this.skipLf && bytes.startsWith("\n") ? 1 : 0;
    this.skipLf = false;
    for (const match of bytes.matchAll(/\r\n?|\n/gu)) {
      const end = match.index!;
      if (end < offset) continue;
      this.lineBytes += end - offset;
      if (this.lineBytes === 0) {
        this.finishFrame();
      } else {
        this.append(chunk, offset, end, true);
        this.lineBytes = 0;
      }
      offset = end + match[0].length;
      this.skipLf = offset === length && match[0] === "\r";
    }
    this.lineBytes += length - offset;
    this.append(chunk, offset, length, false);
  }

  private append(chunk: Buffer, start: number, end: number, newline: boolean): void {
    const size = end - start + Number(newline);
    if (!size || this.frameBytes > maxFrameBytes) return;
    if (this.frameBytes + size > maxFrameBytes) {
      this.captureLimited = true;
      this.frameBytes = maxFrameBytes + 1;
      return;
    }
    const frame = this.frame ??= Buffer.alloc(maxFrameBytes);
    chunk.copy(frame, this.frameBytes, start, end);
    this.frameBytes += end - start;
    if (newline) frame[this.frameBytes++] = 10;
  }

  private finishFrame(): void {
    const frameBytes = this.frameBytes;
    this.frameBytes = 0;
    if (frameBytes === 0 || frameBytes > maxFrameBytes) return;
    const data = this.frame!.toString("utf8", 0, frameBytes).split("\n")
      .filter(line => line === "data" || line.startsWith("data:"))
      .map(line => line.slice(line.startsWith("data: ") ? 6 : 5));
    if (data.length === 0) return;
    const json = data.join("\n");
    if (json === "[DONE]") return;
    const event = parseObject(json);
    if (!event) {
      this.captureLimited = true;
      return;
    }
    this.event(event);
  }

  private event(event: Record<string, unknown>): void {
    switch (event.type) {
      case "content_block_start": {
        const block = object(event.content_block);
        if (block?.type !== "tool_use") return;
        const id = validated(diagnosticToolUseId, block.id);
        if (!id || this.tools.has(id)) return;
        if (this.tools.size === maxDiagnosticTools) this.captureLimited = true;
        else this.tools.set(id, undefined);
        return;
      }
      case "message_delta": {
        const delta = object(event.delta);
        if (!delta) return;
        this.messageDelta = true;
        const reason = validated(stopReason, delta.stop_reason);
        if (typeof delta.stop_reason === "string") this.terminalDeltaMs ??= this.elapsed();
        if (reason) this.stopReason = reason;
        this.readSafeguards(delta.safeguard_results);
        return;
      }
      case "message_stop":
        this.messageStop = true;
        this.messageStopMs ??= this.elapsed();
        return;
      case "error":
        this.streamError = validated(streamErrorType, object(event.error)?.type) ?? "other";
    }
  }

  private readSafeguards(value: unknown): void {
    if (value == null) return;
    if (!Array.isArray(value)) {
      this.safeguardStatus = "unrecognized";
      return;
    }
    const matches = value.filter(item => object(item)?.type === "dangerous_tool_use");
    if (matches.length === 0) return;
    const status = matches.length === 1 ? object(object(matches[0])?.status) : undefined;
    this.safeguardStatus = validated(safeguardStatus, status?.type) ?? "unrecognized";
    if (this.safeguardStatus !== "available") return;
    const results = object(status?.tool_uses);
    if (!results) {
      this.safeguardStatus = "unrecognized";
      return;
    }
    for (const id of this.tools.keys()) {
      if (!Object.hasOwn(results, id)) continue;
      const entry = object(results[id]);
      this.tools.set(id, validated(diagnosticVerdict, { status: entry?.type, ...(entry?.type === "evaluated" ? { outcome: entry.outcome } : {}) }) ?? { status: "unrecognized" });
    }
  }

  private elapsed(): number {
    return Math.round(performance.now() - this.start);
  }

  finish(httpStatus: number | null, failure?: Failure, upstreamError?: StreamDiagnosticRecord["upstreamError"]): StreamDiagnosticRecord {
    const complete = this.terminalDeltaMs !== undefined && this.messageStop;
    const result = failure ?? (this.streamError ? "stream_error" : !this.streaming ? "non_streaming" : complete ? "complete" : "incomplete_stream");
    const captureLimited = this.captureLimited || this.frameBytes > 0;
    return {
      id: randomUUID(), startedAt: this.startedAt, model: this.model, reasoningEffort: this.reasoningEffort,
      anthropicVersion: this.anthropicVersion, gatewayVersion: this.gatewayVersion, requestIds: this.requestIds,
      betaRequested: this.betaRequested, safeguardBetaRequested: this.safeguardBetaRequested, safeguardsRequested: this.safeguardsRequested,
      httpStatus, upstreamStatus: this.upstreamStatus, upstreamError, headersMs: this.headersMs, firstByteMs: this.firstByteMs,
      terminalDeltaMs: this.terminalDeltaMs, messageStopMs: this.messageStopMs, elapsedMs: this.elapsed(),
      messageDelta: this.messageDelta, messageStop: this.messageStop, stopReason: this.stopReason, result,
      captureLimited, streamError: this.streamError,
      safeguards: this.safeguardStatus ?? (result === "complete" && !captureLimited ? "no_result" : this.streaming ? "incomplete" : "not_observed"),
      tools: [...this.tools].flatMap(([id, verdict]) => verdict ? [{ id, verdict }] : []),
      toolsWithoutVerdict: [...this.tools].flatMap(([id, verdict]) => verdict ? [] : [id]),
    };
  }
}
