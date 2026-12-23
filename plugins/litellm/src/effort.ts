import type { ModelReasoningEffort } from "@get-bb/plugin-sdk/provider-bridge";
import { corporateBaseUrl, type GatewayOptions } from "./config.js";

const levels = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const onPremModel = "00 Local - On-Prem (private)";
const onPremWireEfforts = ["low", "medium"] as const;
const onPremDefaultEffort = "xhigh";
const onPremMessagesEfforts = [...onPremWireEfforts, onPremDefaultEffort] as const;
type Effort = typeof levels[number];
type EffortGateway = Pick<GatewayOptions, "engine" | "baseUrl">;
export const defaultEffort = "effort-default";

// LiteLLM's model cost map and the corporate Messages API contract define
// the levels for these exact upstream models.
const standard = ["low", "medium", "high", "xhigh"] as const;
const maximum = [...standard, "max"] as const;
const optional = ["none", ...standard] as const;
const modelProfiles = new Map<string, readonly Effort[]>([
  ["claude-fable-5-1", maximum],
  ["claude-opus-5-5", maximum],
  ["claude-sonnet-5", maximum],
  ["gpt-5.3-codex", standard],
  ["gpt-5.4-mini", optional],
  ["gpt-5.6-sol", optional],
  ["gpt-5.6-terra", optional],
  ["gpt-5.6-luna", optional],
  ["gpt-6-sol", ["none", ...maximum]],
  ["gpt-6-luna", ["none", ...maximum]],
  ["gpt-6-astra", maximum],
  ["gpt-6.1-sol", maximum],
]);

// Exact deployment IDs verified via the corporate gateway's /model/info.
// Used only for effort discovery when metadata for a deployment is missing.
const corporateProfiles = new Map([
  ["01 Top - Anthropic - Claude Fable 5.1", "claude-fable-5-1"],
  ["01 Top - Anthropic - Claude Opus 5.5", "claude-opus-5-5"],
  ["02 Coding - Anthropic - Claude Sonnet 5", "claude-sonnet-5"],
  ["01 Top - OpenAI - GPT-5.6 Sol", "gpt-5.6-sol"],
  ["01 Top - OpenAI - GPT-5.6 Terra", "gpt-5.6-terra"],
  ["01 Top - OpenAI - GPT-6 Astra", "gpt-6-astra"],
  ["01 Top - OpenAI - GPT-6 Sol", "gpt-6-sol"],
  ["01 Top - OpenAI - GPT-6.1 Sol", "gpt-6.1-sol"],
  ["02 Coding - OpenAI - GPT-5.3-Codex", "gpt-5.3-codex"],
  ["04 Fast - OpenAI - GPT-5.4 Mini", "gpt-5.4-mini"],
  ["04 Fast - OpenAI - GPT-5.6 Luna", "gpt-5.6-luna"],
  ["04 Fast - OpenAI - GPT-6 Luna", "gpt-6-luna"],
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isCorporateClaude(gateway: EffortGateway): boolean {
  return gateway.engine === "claude-code" && gateway.baseUrl === corporateBaseUrl;
}

function isCorporateOnPrem(gateway: EffortGateway, model: unknown): boolean {
  return model === onPremModel && isCorporateClaude(gateway);
}

export function modelEfforts(gateway: EffortGateway, id: string, model: string, info: Map<string, unknown[]>) {
  if (isCorporateOnPrem(gateway, model)) {
    return {
      defaultReasoningEffort: "effort-" + onPremDefaultEffort,
      supportedReasoningEfforts: onPremMessagesEfforts.map(level => ({
        reasoningEffort: "effort-" + level,
        description: level === onPremDefaultEffort
          ? "Использовать уровень по умолчанию на шлюзе (xhigh)."
          : "Передать reasoning_effort = " + level + ".",
      })),
    };
  }
  function profile(name: string) {
    const canonical = name.split("/").at(-1)!.toLowerCase();
    const modelId = canonical.startsWith("claude-") ? canonical.replaceAll(".", "-") : canonical;
    return modelProfiles.get(modelId) ?? [];
  }
  const confirmedModel = gateway.baseUrl === corporateBaseUrl && model === id ? corporateProfiles.get(id) : undefined;
  const deployments = info.get(model) ?? info.get(id);
  const supported = deployments ? levels.filter(level => deployments.every(deployment => {
    const row = record(deployment);
    const meta = record(row?.model_info);
    const upstream = record(row?.litellm_params)?.model;
    return typeof upstream === "string"
      && meta?.supports_reasoning !== false
      && meta?.["supports_" + level + "_reasoning_effort"] !== false
      && profile(upstream).includes(level);
  })) : profile(confirmedModel ?? model);
  return {
    defaultReasoningEffort: supported.length ? defaultEffort : "medium",
    supportedReasoningEfforts: supported.length ? [
      { reasoningEffort: defaultEffort, description: "Использовать уровень по умолчанию на шлюзе." },
      ...supported.map(level => ({ reasoningEffort: "effort-" + level, description: "Передать reasoning.effort = " + level + "." })),
    ] : [],
  };
}

export const effortLabels = [
  { id: defaultEffort, label: "Default" },
  ...levels.map(level => ({ id: "effort-" + level, label: level })),
];

export type ReasoningSelection = { model: string; effort?: Effort };

export function reasoningSelection(
  model: string, selected: unknown, supported: ModelReasoningEffort[], gateway: EffortGateway,
): ReasoningSelection | undefined {
  if (!supported.length) return;
  // Missing and legacy unprefixed settings leave native On-Prem effort in effect.
  if (isCorporateOnPrem(gateway, model) && !(typeof selected === "string" && selected.startsWith("effort-"))) return;
  const effort = levels.find(level => selected === "effort-" + level);
  return { model, effort: supported.some(option => option.reasoningEffort === selected) ? effort : undefined };
}

function removeOutputEffort(payload: Record<string, unknown>, output: Record<string, unknown>): void {
  delete output.effort;
  if (!Object.keys(output).length) delete payload.output_config;
}

function normalizeOnPremMessages(payload: Record<string, unknown>, selection: ReasoningSelection | undefined): boolean {
  const output = record(payload.output_config);
  const nativeEffort = output && Object.hasOwn(output, "effort");
  const requestedEffort = nativeEffort ? output.effort : payload.reasoning_effort;
  // Omit xhigh so the backend uses its default without LiteLLM lowering it to high.
  const effort = onPremWireEfforts.find(level => level === (selection ? selection.effort : requestedEffort));

  // LiteLLM can translate adaptive thinking to an effort this deployment rejects.
  const adaptiveThinking = record(payload.thinking)?.type === "adaptive";
  if (adaptiveThinking) delete payload.thinking;
  if (nativeEffort) removeOutputEffort(payload, output);

  const changesEffort = effort !== payload.reasoning_effort;
  if (changesEffort) {
    if (effort === undefined) delete payload.reasoning_effort;
    else payload.reasoning_effort = effort;
  }
  return adaptiveThinking || Boolean(nativeEffort) || changesEffort;
}

export function applyReasoning(
  body: Buffer<ArrayBuffer>, path: string, selection: ReasoningSelection | undefined,
  gateway: EffortGateway,
): Buffer<ArrayBuffer> {
  const messages = path === "/v1/messages";
  if ((!messages && path !== "/v1/responses") || (!selection && !(messages && isCorporateClaude(gateway)))) return body;

  let payload: Record<string, unknown> | undefined;
  try { payload = record(JSON.parse(body.toString("utf8"))); } catch { return body; }
  if (!payload) return body;
  const activeSelection = payload.model === selection?.model ? selection : undefined;
  if (isCorporateOnPrem(gateway, payload.model)) {
    return messages && normalizeOnPremMessages(payload, activeSelection) ? Buffer.from(JSON.stringify(payload)) : body;
  }
  if (!activeSelection) return body;

  const reasoning = { ...record(payload.reasoning) };
  if (activeSelection.effort === undefined) delete reasoning.effort;
  else reasoning.effort = activeSelection.effort;
  if (Object.keys(reasoning).length) payload.reasoning = reasoning;
  else delete payload.reasoning;

  if (messages) {
    const output = record(payload.output_config);
    if (output && "effort" in output) removeOutputEffort(payload, output);
  }
  return Buffer.from(JSON.stringify(payload));
}
