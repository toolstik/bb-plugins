import { z } from "zod";
import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";
import { posix, win32 } from "node:path";

// Match the alphabet and suffix length used by BB's raw thread ID schema.
export const bbThreadId = z.string().length(14).regex(/^thr_[23456789abcdefghijkmnpqrstuvwxyz]{10}$/u);
export const streamDiagnosticsKind = "stream-diagnostics";
export const streamDiagnosticsExtension = `litellm/${streamDiagnosticsKind}` as const;
export const streamDiagnosticsOption = {
  id: streamDiagnosticsKind,
  label: "Диагностика HTTP-потока",
  type: "boolean",
  value: false,
} satisfies NonNullable<AvailableModel["sessionOptions"]>[number];

export const maxDiagnosticTools = 32;
const duration = z.number().int().nonnegative();
const httpStatus = z.number().int().min(100).max(599);
export const diagnosticModel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,127}$/u);
export const diagnosticToolUseId = z.string().regex(/^(?:toolu|call)_[A-Za-z0-9_]{8,64}$/u);
export const diagnosticRequestId = z.string().regex(/^(?:(?:req(?:uest)?|call|litellm)[_-][A-Za-z0-9_-]{6,80}|[a-f0-9]{16}|[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu);
export const anthropicVersion = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
export const gatewayVersion = z.string().regex(/^v?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:rc|dev|beta|alpha)\.?\d{0,6})?$/u);
export const stopReason = z.enum(["end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal", "model_context_window_exceeded"]);
export const streamErrorType = z.enum(["invalid_request_error", "authentication_error", "permission_error", "not_found_error", "request_too_large", "rate_limit_error", "api_error", "overloaded_error", "other"]);
export const upstreamErrorCategory = z.enum([
  "unsupported_parameter", "invalid_parameter", "missing_parameter", "invalid_request",
  "context_length_exceeded", "model_not_found", "provider_not_configured", "not_found", "authentication", "permission",
  "request_too_large", "rate_limit", "quota_exceeded", "overloaded", "api_error",
]);
export const upstreamErrorParameter = z.enum([
  "model", "messages", "system", "max_tokens", "stream", "temperature", "top_p", "top_k",
  "stop_sequences", "tools", "tool_choice", "thinking", "thinking.type", "thinking.budget_tokens",
  "output_config", "output_config.effort", "output_config.format", "reasoning_effort",
  "context_management", "metadata", "safeguards", "anthropic-beta", "anthropic-version",
]);
export const maxUpstreamErrorParameters = 4;
export const upstreamErrorReason = z.strictObject({
  category: upstreamErrorCategory,
  parameters: z.array(upstreamErrorParameter).min(1).max(maxUpstreamErrorParameters).optional(),
});
export type UpstreamErrorReason = z.infer<typeof upstreamErrorReason>;
const httpDump = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("saved"),
    path: z.string().max(4096).refine(path => !/[\u0000-\u001f\u007f]/u.test(path) && (posix.isAbsolute(path) || win32.isAbsolute(path))),
    complete: z.boolean(),
    limited: z.boolean(),
  }),
  z.strictObject({ status: z.literal("failed") }),
]);
export const safeguardStatus = z.enum(["available", "unavailable", "unsupported", "unrecognized"]);
export const diagnosticVerdict = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("evaluated"), outcome: z.enum(["flagged", "not_flagged"]) }),
  z.strictObject({ status: z.enum(["skipped", "unavailable", "unrecognized"]) }),
]);

export const streamDiagnosticRecord = z.strictObject({
  id: z.uuid(),
  startedAt: z.iso.datetime(),
  model: diagnosticModel.optional(),
  reasoningEffort: z.enum(["none", "low", "medium", "high", "xhigh", "max"]).optional(),
  anthropicVersion: anthropicVersion.optional(),
  gatewayVersion: gatewayVersion.optional(),
  requestIds: z.strictObject({
    "x-litellm-call-id": diagnosticRequestId.optional(),
    "request-id": diagnosticRequestId.optional(),
    "x-request-id": diagnosticRequestId.optional(),
  }),
  betaRequested: z.boolean(),
  safeguardBetaRequested: z.boolean(),
  safeguardsRequested: z.boolean().nullable(),
  httpStatus: httpStatus.nullable(),
  upstreamStatus: httpStatus.optional(),
  upstreamError: upstreamErrorReason.optional(),
  httpDump: httpDump.optional(),
  headersMs: duration.optional(),
  firstByteMs: duration.optional(),
  terminalDeltaMs: duration.optional(),
  messageStopMs: duration.optional(),
  elapsedMs: duration,
  messageDelta: z.boolean(),
  messageStop: z.boolean(),
  stopReason: stopReason.optional(),
  result: z.enum(["complete", "incomplete_stream", "stream_error", "non_streaming", "http_error", "request_too_large", "credential_error", "connection_error", "client_aborted", "timeout"]),
  captureLimited: z.boolean(),
  streamError: streamErrorType.optional(),
  safeguards: z.enum(["available", "unavailable", "unsupported", "unrecognized", "no_result", "incomplete", "not_observed"]),
  tools: z.array(z.strictObject({
    id: diagnosticToolUseId,
    verdict: diagnosticVerdict,
  })).max(maxDiagnosticTools),
  toolsWithoutVerdict: z.array(diagnosticToolUseId).max(maxDiagnosticTools),
});
export type StreamDiagnosticRecord = z.infer<typeof streamDiagnosticRecord>;
