import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { type Limits, type UsageWindow } from "./server.ts";

const LIST_METHOD = "provider-usage.v1.listResources";
const GET_METHOD = "provider-usage.v1.getResource";

type Measurement = {
  observedAt: number;
  usage: { status: "ok"; windows: UsageWindow[] } | { status: "error"; message: string };
};

type Sources = Record<string, Record<string, Measurement>>;

function measured(observedAt: number, ...windows: UsageWindow[]): Measurement {
  return { observedAt, usage: { status: "ok", windows } };
}

function window(kind: string, label: string, usedPercent: number): UsageWindow {
  return { kind, label, usedPercent, resetsAt: null };
}

async function start(t: TestContext, sources: Sources) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "statusline",
    sdk: {
      plugins: {
        experimental_discoverRpc: async (query) => {
          assert.deepEqual(query, { method: LIST_METHOD });
          return Object.keys(sources).map((pluginId) => ({ pluginId }));
        },
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          const measurements = sources[pluginId];
          if (method === LIST_METHOD) {
            assert.deepEqual(input, {});
            const resources = Object.keys(measurements).map((providerId) => ({ id: providerId, providerId }));
            return outputSchema.parse({ resources });
          }
          assert.equal(method, GET_METHOD);
          const resourceId = (input as { resourceId: string }).resourceId;
          assert.deepEqual(input, { resourceId, refresh: false });
          return outputSchema.parse(measurements[resourceId]);
        },
      },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  return (providerId: string) => harness.behavior.callRpc("usage_limits", { providerId }) as Promise<Limits>;
}

test("Codex with no quota windows returns an explicit unavailability reason", async (t) => {
  const limits = await start(t, {
    "provider-codex": { codex: measured(200) },
    "provider-claude-code": { "claude-code": measured(300, window("weekly", "Weekly limit", 35)) },
  });
  assert.deepEqual(await limits("codex"), {
    usage: null,
    source: null,
    observedAt: null,
    error: "provider-codex: no quota windows reported",
  });
});

test("Codex uses the pool for empty native usage and prefers a newer native zero on refresh", async (t) => {
  let now = 200_000;
  t.mock.method(Date, "now", () => now);
  const pooled = window("weekly", "Weekly limit", 12);
  const zero = window("weekly", "Weekly limit", 0);
  const sources = {
    "provider-codex": { codex: measured(200) },
    "account-pool": { codex: measured(100, pooled) },
  };
  const limits = await start(t, sources);

  assert.deepEqual(await limits("codex"), {
    ...measured(100, pooled), source: "account-pool", error: null,
  });

  now += 31_000;
  sources["provider-codex"].codex = measured(300, zero);
  assert.deepEqual(await limits("codex"), {
    ...measured(300, zero), source: "provider-codex", error: null,
  });

  now += 31_000;
  sources["provider-codex"].codex = measured(400);
  sources["account-pool"].codex = measured(350);
  const result = await limits("codex");
  assert.equal(result.usage, null);
  assert.equal(result.source, null);
  assert.equal(result.observedAt, null);
  assert.ok(result.error);
  assert.deepEqual(result.error.split("; ").sort(), [
    "account-pool: no quota windows reported",
    "provider-codex: no quota windows reported",
  ]);
});

test("preserves Claude Code model windows, ACP quotas and both LiteLLM aliases", async (t) => {
  const claude = { ...window("weekly", "Fable weekly limit", 60), model: "fable" };
  const acp = window("daily", "Daily limit", 15);
  const claudeBudget = {
    ...window("custom", "Paid model budget", 20),
    cost: { usedUsdCents: 400, limitUsdCents: 2000 },
  };
  const codexBudget = {
    ...window("custom", "Paid model budget", 0),
    cost: { usedUsdCents: 0, limitUsdCents: 3000 },
  };
  const sources = {
    "provider-claude-code": { "claude-code": measured(110, claude) },
    "provider-acp": { "acp-opencode": measured(120, acp) },
    litellm: {
      "litellm-claude-code": measured(130, claudeBudget),
      "litellm-codex": measured(140, codexBudget),
    },
  };
  const limits = await start(t, sources);
  for (const [source, resources] of Object.entries(sources)) {
    for (const [providerId, measurement] of Object.entries(resources)) {
      assert.deepEqual(await limits(providerId), { ...measurement, source, error: null });
    }
  }
});

test("retains source errors and reports providers with no matching resource", async (t) => {
  const limits = await start(t, {
    "provider-codex": { codex: measured(200) },
    "account-pool": { codex: { observedAt: 100, usage: { status: "error", message: "temporarily unavailable" } } },
  });
  const result = await limits("codex");
  assert.ok(result.error);
  assert.deepEqual(result.error.split("; ").sort(), [
    "account-pool: temporarily unavailable",
    "provider-codex: no quota windows reported",
  ]);
  assert.deepEqual(await limits("claude-code"), {
    usage: null,
    source: null,
    observedAt: null,
    error: "no usage source reports limits for claude-code",
  });
});
