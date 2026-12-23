import {
  maxUpstreamErrorParameters, upstreamErrorParameter, type UpstreamErrorReason,
} from "./stream-diagnostics-contract.js";

const maxErrorBytes = 16 * 1024;
const errorReadTimeoutMs = 1_000;
type Category = UpstreamErrorReason["category"];
type Parameter = NonNullable<UpstreamErrorReason["parameters"]>[number];

const categories = new Map<string, Category>([
  ["unsupported_parameter", "unsupported_parameter"],
  ["unknown_parameter", "unsupported_parameter"],
  ["invalid_parameter", "invalid_parameter"],
  ["invalid_value", "invalid_parameter"],
  ["unsupported_value", "invalid_parameter"],
  ["missing_required_parameter", "missing_parameter"],
  ["invalid_request_error", "invalid_request"],
  ["context_length_exceeded", "context_length_exceeded"],
  ["model_not_found", "model_not_found"],
  ["not_found_error", "not_found"],
  ["authentication_error", "authentication"],
  ["invalid_api_key", "authentication"],
  ["permission_error", "permission"],
  ["request_too_large", "request_too_large"],
  ["rate_limit_error", "rate_limit"],
  ["rate_limit_exceeded", "rate_limit"],
  ["insufficient_quota", "quota_exceeded"],
  ["budget_exceeded", "quota_exceeded"],
  ["overloaded_error", "overloaded"],
  ["api_error", "api_error"],
]);

const summaries: Record<Category, string> = {
  unsupported_parameter: "The gateway or selected model does not support a request parameter. Check the model's supported settings.",
  invalid_parameter: "The gateway rejected a parameter value. Check the request settings for the selected model.",
  missing_parameter: "The request is missing a required parameter. Check the Messages API configuration.",
  invalid_request: "The gateway rejected the Messages request. Check the model's Messages API compatibility and request settings.",
  context_length_exceeded: "The request exceeds the model's context limit. Shorten the input or select a model with a larger context window.",
  model_not_found: "The selected model is unavailable. Check its LiteLLM model alias and deployment.",
  provider_not_configured: "LiteLLM could not determine the model's provider. Check the model alias and upstream provider mapping.",
  not_found: "The gateway could not find the requested resource. Check the gateway route and model configuration.",
  authentication: "The gateway rejected authentication. Check the configured LiteLLM credential.",
  permission: "The gateway denied access. Check the key's permissions for the selected model.",
  request_too_large: "The request is too large. Reduce the input size.",
  rate_limit: "The gateway reported a rate limit. Retry after the limit clears.",
  quota_exceeded: "The gateway reported a quota or budget limit. Check the LiteLLM quota and budget.",
  overloaded: "The upstream service is overloaded. Retry later.",
  api_error: "The upstream service reported an API error. Check the LiteLLM logs.",
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parameter(value: unknown): Parameter | undefined {
  const parsed = upstreamErrorParameter.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function reason(category: Category, candidates: unknown[] = []): UpstreamErrorReason {
  const parameters = new Set<Parameter>();
  for (const candidate of candidates) {
    const name = parameter(candidate);
    if (name) parameters.add(name);
    if (parameters.size === maxUpstreamErrorParameters) break;
  }
  return parameters.size ? { category, parameters: [...parameters] } : { category };
}

function matchMessage(message: unknown): UpstreamErrorReason | undefined {
  if (typeof message !== "string") return;
  if (message.startsWith("litellm.ContextWindowExceededError:")) return reason("context_length_exceeded");
  const badRequestPrefix = "litellm.BadRequestError:";
  const badRequest = message.startsWith(badRequestPrefix);
  const detail = badRequest ? message.slice(badRequestPrefix.length).trimStart() : message;
  if (/^Invalid model name passed in(?=[.:\s]|$)/u.test(detail)) return reason("model_not_found");
  if (/^LLM Provider NOT provided(?=[.:\s]|$)/u.test(detail)) return reason("provider_not_configured");

  // LiteLLM uses a Python list for these names. Match only the leading clause.
  const list = /^(?:litellm\.UnsupportedParamsError: )?[\w/-]+ does not support parameters: \[([^\]\r\n]*)\]/u.exec(detail)?.[1];
  if (list !== undefined || detail.startsWith("litellm.UnsupportedParamsError:")) {
    const names = list?.split(",", 16).map(entry => /^(['"])([\w.-]+)\1$/u.exec(entry.trim())?.[2]);
    return reason("unsupported_parameter", names);
  }
  const named = /^(Unsupported parameter|Unknown parameter|Missing required parameter|Missing required argument): (['"])([\w.-]+)\2(?=[:.\s]|$)/u.exec(detail);
  if (named) {
    return reason(named[1]?.startsWith("Missing") ? "missing_parameter" : "unsupported_parameter", [named[3]]);
  }
  const validation = /^([\w.-]+): (Extra inputs are not permitted|Field required)(?:[.\r\n]|$)/u.exec(detail);
  if (validation && parameter(validation[1])) {
    return reason(validation[2] === "Field required" ? "missing_parameter" : "unsupported_parameter", [validation[1]]);
  }
  const missing = /^(messages|max_tokens) is required(?=[.:\s]|$)/u.exec(detail);
  if (missing) return reason("missing_parameter", [missing[1]]);
  if (badRequest) return reason("invalid_request");
}

function classify(payload: unknown): UpstreamErrorReason | undefined {
  const envelope = object(payload);
  const error = object(envelope?.error);
  if (error && (envelope?.type === undefined || envelope.type === "error")) {
    const code = typeof error.code === "string" ? categories.get(error.code) : undefined;
    const type = typeof error.type === "string" ? categories.get(error.type) : undefined;
    const category = code ?? type;
    const matched = category && category !== "invalid_request" ? undefined : matchMessage(error.message);
    const result = matched?.category ?? category;
    if (!result) return;
    if (["unsupported_parameter", "invalid_parameter", "missing_parameter", "invalid_request"].includes(result)) {
      return reason(result, [error.param, ...(matched?.parameters ?? [])]);
    }
    return reason(result);
  }

  // FastAPI validation errors put the protocol field in loc and may echo values in input.
  if (!Array.isArray(envelope?.detail)) return;
  for (const issue of envelope.detail) {
    const entry = object(issue);
    if (!entry || !Array.isArray(entry.loc)) continue;
    const [source, ...path] = entry.loc;
    if ((source !== "body" && source !== "header") || !path.every(part => typeof part === "string")) continue;
    const name = parameter(path.join("."));
    if (!name) continue;
    if (entry.type === "missing") return reason("missing_parameter", [name]);
    if (entry.type === "extra_forbidden") return reason("unsupported_parameter", [name]);
    if (entry.type === "literal_error" || entry.type === "int_type" || entry.type === "string_type") {
      return reason("invalid_parameter", [name]);
    }
  }
}

export async function readUpstreamError(response: Pick<Response, "body" | "headers">): Promise<UpstreamErrorReason | undefined> {
  if (!response.body) return;
  if (
    !/^application\/(?:json|problem\+json)(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "") ||
    Number(response.headers.get("content-length")) > maxErrorBytes
  ) {
    void response.body.cancel().catch(() => undefined);
    return;
  }

  const reader = response.body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, errorReadTimeoutMs);
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return;
      if (done) break;
      size += value.byteLength;
      if (size > maxErrorBytes) {
        void reader.cancel().catch(() => undefined);
        return;
      }
      if (value.byteLength) chunks.push(value);
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
    return classify(JSON.parse(json));
  } catch {
    // The status and a validated request ID are still available if the error body fails.
    return;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export function upstreamErrorMessage(status: number, error?: UpstreamErrorReason, requestId?: string): string {
  let message = `Corporate LiteLLM returned HTTP ${status}.`;
  if (error) message += ` ${summaries[error.category]}`;
  if (error?.parameters) message += ` Request fields ${error.parameters.join(", ")}.`;
  if (requestId) message += ` Gateway request ID ${requestId}.`;
  return message;
}
