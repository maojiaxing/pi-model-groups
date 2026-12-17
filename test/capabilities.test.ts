import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  VIRTUAL_GROUP_THINKING_LEVEL_MAP,
  aggregateGroupModel,
  buildProviderModels,
  resolveGroupCandidates,
} from "../src/capabilities.js";
import { VIRTUAL_PROVIDER_API, createDefaultConfig } from "../src/config.js";
import { getModelSupportedThinkingLevels } from "../src/router.js";
import type { ModelLike, ModelRegistryLike } from "../src/types.js";

function createMockRegistry(models: ModelLike[]): ModelRegistryLike {
  return {
    find: (provider, id) =>
      models.find((m) => m.provider === provider && m.id === id),
    getAll: () => models,
  };
}

describe("virtual model capability aggregation", () => {
  const models: ModelLike[] = [
    {
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      api: "anthropic-messages",
      provider: "anthropic",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    },
    {
      id: "gpt-5.2-codex",
      name: "GPT 5.2 Codex",
      api: "openai-responses",
      provider: "openai",
      reasoning: true,
      input: ["text"],
      cost: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 16_384,
    },
    {
      id: "gpt-4.1-mini",
      name: "GPT 4.1 Mini",
      api: "openai-completions",
      provider: "openai",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 32_768,
    },
  ];

  it("conservatively aggregates contextWindow, maxTokens, reasoning, and input intersection", () => {
    const config = createDefaultConfig();
    config.groups = {
      mixed: {
        id: "mixed",
        name: "Mixed Group",
        models: [
          "anthropic/claude-sonnet-4-5",
          "openai/gpt-5.2-codex",
          "openai/gpt-4.1-mini",
        ],
      },
      reasoningOnly: {
        id: "reasoningOnly",
        name: "Reasoning Only",
        models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2-codex"],
      },
    };

    const registry = createMockRegistry(models);
    const mixed = aggregateGroupModel(config.groups.mixed!, config, registry);
    assert.equal(mixed.api, VIRTUAL_PROVIDER_API);
    assert.equal(mixed.contextWindow, 128_000); // min(200k, 128k, 1M)
    assert.equal(mixed.maxTokens, 16_384); // min(64k, 16384, 32768)
    assert.equal(mixed.reasoning, true); // some(true, true, false) => true
    assert.deepEqual(mixed.thinkingLevelMap, VIRTUAL_GROUP_THINKING_LEVEL_MAP);
    assert.deepEqual(
      getModelSupportedThinkingLevels({
        ...mixed,
        api: VIRTUAL_PROVIDER_API,
        provider: "group",
      }),
      ["off", "low", "medium", "high", "max"],
    );
    assert.deepEqual(mixed.input, ["text"]); // ["text","image"] ∩ ["text"] ∩ ["text","image"]

    const reasoningOnly = aggregateGroupModel(
      config.groups.reasoningOnly!,
      config,
      registry,
    );
    assert.equal(reasoningOnly.reasoning, true);
    assert.equal(reasoningOnly.contextWindow, 128_000);
    assert.equal(reasoningOnly.maxTokens, 16_384);
  });

  it("respects explicit group capability overrides over conservative aggregation", () => {
    const config = createDefaultConfig();
    config.groups = {
      custom: {
        id: "custom",
        name: "Custom Override",
        models: ["anthropic/claude-sonnet-4-5", "openai/gpt-4.1-mini"],
        capabilities: {
          contextWindow: 500_000,
          maxTokens: 40_000,
          reasoning: true,
          input: ["text", "image"],
        },
      },
    };

    const registry = createMockRegistry(models);
    const custom = aggregateGroupModel(config.groups.custom!, config, registry);
    assert.equal(custom.contextWindow, 500_000);
    assert.equal(custom.maxTokens, 40_000);
    assert.equal(custom.reasoning, true);
    assert.deepEqual(custom.input, ["text", "image"]);
  });

  it("provides safe defaults at startup before modelRegistry is available", () => {
    const config = createDefaultConfig();
    const virtualModels = buildProviderModels(config, undefined);
    assert.equal(virtualModels.length, 3);
    const coding = virtualModels.find((m) => m.id === "coding");
    const fastLong = virtualModels.find((m) => m.id === "fast-long");
    assert.ok(coding);
    assert.equal(coding.contextWindow, 128_000);
    assert.equal(coding.maxTokens, 8_192);
    assert.equal(coding.reasoning, true); // thinkingLevel = "medium"
    assert.equal(fastLong?.reasoning, false); // thinkingLevel = "off"
  });

  it("expands bare model IDs and regex selectors in priority order, deduplicates, and excludes virtual provider", () => {
    const extendedModels: ModelLike[] = [
      ...models,
      {
        id: "claude-sonnet-4-5",
        name: "Bedrock Claude Sonnet 4.5",
        api: "anthropic-messages",
        provider: "bedrock",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 180_000,
        maxTokens: 32_000,
      },
      {
        id: "coding",
        name: "Virtual Self",
        api: VIRTUAL_PROVIDER_API,
        provider: "group",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8_192,
      },
    ];

    const config = createDefaultConfig();
    config.groups = {
      smart: {
        id: "smart",
        name: "Smart Match",
        models: [
          "claude-sonnet-4-5", // bare model ID -> matches anthropic + bedrock
          "/^gpt-/i", // regex matching gpt-5.2-codex and gpt-4.1-mini
          "anthropic/claude-sonnet-4-5", // already matched -> deduplicated
          "/.*/", // broad regex -> must NEVER include group/coding!
        ],
      },
      providerRegex: {
        id: "providerRegex",
        name: "Provider Scoped Regex",
        models: [
          {
            kind: "regex",
            raw: "openai:/^gpt-5/",
            pattern: "^gpt-5",
            flags: "i",
            provider: "openai",
          },
        ],
      },
    };

    const registry = createMockRegistry(extendedModels);
    const resolved = resolveGroupCandidates(config.groups.smart!, config, registry);
    assert.deepEqual(
      resolved.candidates.map((c) => c.modelKey),
      [
        "anthropic/claude-sonnet-4-5",
        "bedrock/claude-sonnet-4-5",
        "openai/gpt-5.2-codex",
        "openai/gpt-4.1-mini",
      ],
    );
    // Conservative aggregation for context/tokens/input; reasoning enabled if any candidate supports it
    const aggregated = aggregateGroupModel(config.groups.smart!, config, registry);
    assert.equal(aggregated.contextWindow, 128_000);
    assert.equal(aggregated.maxTokens, 16_384);
    assert.equal(aggregated.reasoning, true);
    assert.deepEqual(aggregated.input, ["text"]);

    const scoped = resolveGroupCandidates(
      config.groups.providerRegex!,
      config,
      registry,
    );
    assert.deepEqual(
      scoped.candidates.map((c) => c.modelKey),
      ["openai/gpt-5.2-codex"],
    );
  });

  it("uses registry.getAvailable() when present so unconfigured built-in providers are excluded", () => {
    const configuredSol: ModelLike = {
      id: "gpt-6.2-sol",
      name: "GPT 6.2 Sol",
      api: "openai-responses",
      provider: "aether-codex",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 32_768,
    };
    const unconfiguredBuiltinSol: ModelLike = {
      id: "openai/gpt-6.2-sol-fast",
      name: "Vercel Builtin Sol",
      api: "openai-completions",
      provider: "vercel-ai-gateway",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8_192,
    };

    const registry: ModelRegistryLike = {
      find: (p, id) =>
        [unconfiguredBuiltinSol, configuredSol].find(
          (m) => m.provider === p && m.id === id,
        ),
      getAll: () => [unconfiguredBuiltinSol, configuredSol],
      getAvailable: () => [configuredSol],
    };

    const config = createDefaultConfig();
    config.groups = {
      pichu: {
        id: "pichu",
        name: "Pichu",
        models: ["/sol/i"],
      },
    };

    const resolved = resolveGroupCandidates(config.groups.pichu!, config, registry);
    assert.deepEqual(
      resolved.candidates.map((c) => c.modelKey),
      ["aether-codex/gpt-6.2-sol"],
    );
    // Capability aggregation also ignores unconfigured built-in models
    const aggregated = aggregateGroupModel(config.groups.pichu!, config, registry);
    assert.equal(aggregated.contextWindow, 200_000);
    assert.equal(aggregated.maxTokens, 32_768);
    assert.equal(aggregated.reasoning, true);
    assert.deepEqual(aggregated.input, ["text", "image"]);
  });
});
