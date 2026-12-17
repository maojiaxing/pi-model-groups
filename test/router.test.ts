import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ModelCircuitBreaker } from "../src/circuit-breaker.js";
import { VIRTUAL_PROVIDER_API, createDefaultConfig } from "../src/config.js";
import { createLocalEventStream } from "../src/event-stream.js";
import {
  createGroupStreamRouter,
  resolveCandidateThinkingLevel,
} from "../src/router.js";
import type {
  AssistantMessageEventLike,
  AssistantMessageLike,
  ModelGroupsConfig,
  ModelLike,
  ModelRegistryLike,
  SimpleStreamOptionsLike,
} from "../src/types.js";

function makeModel(
  provider: string,
  id: string,
  api: string,
  reasoning = true,
): ModelLike {
  return {
    id,
    name: `${provider}/${id}`,
    api,
    provider,
    reasoning,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

function makeAssistantMessage(
  model: ModelLike,
  text: string,
  stopReason: "stop" | "error" | "aborted" = "stop",
  errorMessage?: string,
): AssistantMessageLike {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 30,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

async function collectEvents(stream: AsyncIterable<AssistantMessageEventLike>) {
  const events: AssistantMessageEventLike[] = [];
  for await (const ev of stream) {
    events.push(ev);
  }
  return events;
}

function successfulStream(model: ModelLike) {
  const stream = createLocalEventStream();
  queueMicrotask(() => {
    const done = makeAssistantMessage(model, "ok", "stop");
    stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: done });
    stream.push({ type: "done", reason: "stop", message: done });
    stream.end(done);
  });
  return stream;
}

describe("cross-protocol router & fallback safety boundaries", () => {
  const anthropicModel = makeModel(
    "anthropic",
    "claude-sonnet-4-5",
    "anthropic-messages",
    true,
  );
  const openaiResponsesModel = makeModel(
    "openai",
    "gpt-5.2-codex",
    "openai-responses",
    true,
  );
  const openaiCompletionsModel = makeModel(
    "openai",
    "gpt-4.1-mini",
    "openai-completions",
    false,
  );

  const virtualCodingModel = makeModel("group", "coding", VIRTUAL_PROVIDER_API, true);

  function buildConfig(): ModelGroupsConfig {
    const cfg = createDefaultConfig();
    cfg.defaults.circuitBreaker = {
      failureThreshold: 2,
      cooldownMs: 10_000,
      decayStrategy: "half",
    };
    cfg.defaults.fallback = {
      maxRetries: 0,
      fallbackDelayMs: 0,
      firstOutputTimeoutMs: 500,
      ignorePatterns: ["\\b400\\b", "invalid_request_error"],
      ignoreBehavior: { countCircuit: false, fallback: false },
    };
    cfg.groups = {
      coding: {
        id: "coding",
        name: "Coding",
        thinkingLevel: "medium",
        models: [
          "anthropic/claude-sonnet-4-5",
          "openai/gpt-5.2-codex",
          "openai/gpt-4.1-mini",
        ],
      },
    };
    return cfg;
  }

  function buildRegistry(models: ModelLike[], legacyOnly = false): ModelRegistryLike {
    const base: ModelRegistryLike = {
      find: (provider, id) =>
        models.find((m) => m.provider === provider && m.id === id),
      getAll: () => models,
    };
    if (legacyOnly) {
      base.getApiKey = async (m) => `legacy-key-${m.provider}`;
    } else {
      base.getApiKeyAndHeaders = async (m) => ({
        ok: true,
        apiKey: `key-${m.provider}`,
        headers: { "x-provider": m.provider },
      });
    }
    return base;
  }

  it("transparently falls back across protocols before first output without duplicate start events", async () => {
    const config = buildConfig();
    const cb = new ModelCircuitBreaker();
    const calls: Array<{ key: string; api: string; opts?: SimpleStreamOptionsLike }> = [];
    const fallbacks: string[] = [];
    const activeRoutes: string[] = [];

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () =>
        buildRegistry([anthropicModel, openaiResponsesModel, openaiCompletionsModel]),
      circuitBreaker: cb,
      createEventStream: createLocalEventStream,
      onFallback: (info) =>
        fallbacks.push(`${info.fromModelKey}->${info.toModelKey}`),
      onRouteActive: (info) => activeRoutes.push(info.modelKey),
      streamSimple: (model, _ctx, opts) => {
        calls.push({ key: `${model.provider}/${model.id}`, api: model.api, opts });
        const s = createLocalEventStream();
        queueMicrotask(() => {
          if (model.api === "anthropic-messages") {
            // Emits pre-output start, then fails with 429 before any content delta
            const partial = makeAssistantMessage(model, "", "stop");
            s.push({ type: "start", partial });
            const err = makeAssistantMessage(
              model,
              "",
              "error",
              "HTTP 429 Too Many Requests",
            );
            s.push({ type: "error", reason: "error", error: err });
            s.end(err);
          } else {
            const partial = makeAssistantMessage(model, "", "stop");
            s.push({ type: "start", partial });
            s.push({ type: "text_start", contentIndex: 0, partial });
            s.push({ type: "text_delta", contentIndex: 0, delta: "Hello from GPT!", partial });
            const finalMsg = makeAssistantMessage(model, "Hello from GPT!", "stop");
            s.push({ type: "done", reason: "stop", message: finalMsg });
            s.end(finalMsg);
          }
        });
        return s;
      },
    });

    const stream = router(virtualCodingModel, { messages: [] }, {
      apiKey: "pi-model-groups-virtual-key",
    });
    const events = await collectEvents(stream);
    const result = await stream.result();

    // Verify cross-protocol fallback occurred inside the single request
    assert.deepEqual(
      calls.map((c) => `${c.key}@${c.api}`),
      [
        "anthropic/claude-sonnet-4-5@anthropic-messages",
        "openai/gpt-5.2-codex@openai-responses",
      ],
    );
    // Verify virtual key was replaced by real provider credentials & headers
    assert.equal(calls[0]?.opts?.apiKey, "key-anthropic");
    assert.equal(calls[1]?.opts?.apiKey, "key-openai");
    assert.equal(calls[1]?.opts?.headers?.["x-provider"], "openai");

    // Verify only ONE 'start' event reached downstream (failed attempt's buffered start was discarded)
    assert.equal(events.filter((e) => e.type === "start").length, 1);
    assert.equal(result.provider, "openai");
    assert.equal(result.api, "openai-responses");
    assert.equal(result.stopReason, "stop");
    assert.deepEqual(fallbacks, ["anthropic/claude-sonnet-4-5->openai/gpt-5.2-codex"]);
    assert.deepEqual(activeRoutes, ["openai/gpt-5.2-codex"]);

    // Verify failure counted for anthropic and success reset openai
    assert.equal(cb.getState("anthropic/claude-sonnet-4-5")?.consecutiveFailures, 1);
    assert.equal(cb.getState("openai/gpt-5.2-codex")?.consecutiveFailures, 0);
  });

  it("prefers the last successful candidate per session and group", async () => {
    const config = buildConfig();
    const preferred = new Map<string, string>();
    const calls: string[] = [];
    let failedFirstAnthropicCall = false;

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: new ModelCircuitBreaker(),
      getPreferredCandidate: (sessionId, groupId) => preferred.get(`${sessionId}\\u0000${groupId}`),
      onRouteSuccess: (info) => {
        if (info.sessionId) preferred.set(`${info.sessionId}\\u0000${info.groupId}`, info.modelKey);
      },
      createEventStream: createLocalEventStream,
      streamSimple: (model, _ctx, options) => {
        const sessionId = options?.sessionId ?? "missing";
        calls.push(`${sessionId}:${model.provider}/${model.id}`);
        const stream = createLocalEventStream();
        queueMicrotask(() => {
          if (sessionId === "one" && model.provider === "anthropic" && !failedFirstAnthropicCall) {
            failedFirstAnthropicCall = true;
            const err = makeAssistantMessage(model, "", "error", "503 unavailable");
            stream.push({ type: "error", reason: "error", error: err });
            stream.end(err);
            return;
          }
          const done = makeAssistantMessage(model, "ok", "stop");
          stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: done });
          stream.push({ type: "done", reason: "stop", message: done });
          stream.end(done);
        });
        return stream;
      },
    });

    const run = async (sessionId: string) => {
      const stream = router(virtualCodingModel, { messages: [] }, { sessionId });
      await collectEvents(stream);
      return stream.result();
    };

    assert.equal((await run("one")).provider, "openai");
    assert.equal((await run("two")).provider, "anthropic");
    assert.equal((await run("one")).provider, "openai");
    assert.deepEqual(calls, [
      "one:anthropic/claude-sonnet-4-5",
      "one:openai/gpt-5.2-codex",
      "two:anthropic/claude-sonnet-4-5",
      "one:openai/gpt-5.2-codex",
    ]);
    assert.equal(preferred.get("one\\u0000coding"), "openai/gpt-5.2-codex");
    assert.equal(preferred.get("two\\u0000coding"), "anthropic/claude-sonnet-4-5");
  });

  it("uses the owning registry's bound streamSimple without manually resolving credentials", async () => {
    const config = buildConfig();
    let authCalls = 0;
    let dispatcherCalls = 0;
    const registry: ModelRegistryLike = {
      find: (provider, id) => [anthropicModel].find((m) => m.provider === provider && m.id === id),
      getAll: () => [anthropicModel],
      getApiKeyAndHeaders: async () => {
        authCalls += 1;
        return { ok: true, apiKey: "registry-key" };
      },
      streamSimple(model, _context, options) {
        assert.equal(this, registry);
        dispatcherCalls += 1;
        assert.equal(options?.apiKey, undefined);
        assert.equal(options?.headers, undefined);
        assert.equal(options?.maxRetries, 0);
        return successfulStream(model);
      },
    };
    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => registry,
      circuitBreaker: new ModelCircuitBreaker(),
      createEventStream: createLocalEventStream,
    });
    const stream = router(virtualCodingModel, { messages: [] }, {
      apiKey: "virtual-key",
      headers: { authorization: "caller-value" },
    });
    await collectEvents(stream);
    assert.equal((await stream.result()).stopReason, "stop");
    assert.equal(dispatcherCalls, 1);
    assert.equal(authCalls, 0);
  });

  it("bounds a hung credential lookup and falls back to the next model", async () => {
    const config = buildConfig();
    config.defaults.fallback.firstOutputTimeoutMs = 25;
    const cb = new ModelCircuitBreaker();
    const registry = buildRegistry([anthropicModel, openaiResponsesModel]);
    registry.getApiKeyAndHeaders = async (model) => {
      if (model.provider === "anthropic") return new Promise(() => {});
      return { ok: true, apiKey: "openai-key" };
    };
    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => registry,
      circuitBreaker: cb,
      createEventStream: createLocalEventStream,
      streamSimple: (model) => successfulStream(model),
    });
    const startedAt = Date.now();
    const stream = router(virtualCodingModel, { messages: [] });
    await collectEvents(stream);
    const result = await stream.result();
    assert.equal(result.stopReason, "stop");
    assert.equal(result.provider, "openai");
    assert.ok(Date.now() - startedAt < 500);
    assert.equal(cb.getState("anthropic/claude-sonnet-4-5")?.consecutiveFailures, 1);
  });

  it("preserves an explicit session thinking-off setting", async () => {
    const config = buildConfig();
    const received: Array<string | undefined> = [];
    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel]),
      getThinkingLevel: () => "off",
      circuitBreaker: new ModelCircuitBreaker(),
      createEventStream: createLocalEventStream,
      streamSimple: (model, _ctx, options) => {
        received.push(options?.reasoning);
        return successfulStream(model);
      },
    });
    const stream = router(virtualCodingModel, { messages: [] }, { sessionId: "off-session" });
    await collectEvents(stream);
    assert.equal((await stream.result()).stopReason, "stop");
    assert.deepEqual(received, [undefined]);
  });

  it("reads a result-only success after fallback and ignores late timed-out output", { timeout: 1000 }, async () => {
    const config = buildConfig();
    config.defaults.fallback.firstOutputTimeoutMs = 15;
    const late = createLocalEventStream();
    const successes: string[] = [];
    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: new ModelCircuitBreaker(),
      createEventStream: createLocalEventStream,
      onRouteSuccess: (info) => { successes.push(info.modelKey); },
      streamSimple: (model) => {
        if (model.provider === "anthropic") return late; // Ignores abort entirely.
        const done = makeAssistantMessage(model, "result only");
        return {
          async *[Symbol.asyncIterator]() {},
          result: async () => done,
          push() {}, end() {},
        };
      },
    });
    const stream = router(virtualCodingModel, { messages: [] });
    const events = await collectEvents(stream);
    assert.equal((await stream.result()).provider, "openai");
    const done = makeAssistantMessage(anthropicModel, "too late");
    late.push({ type: "done", reason: "stop", message: done });
    late.end(done);
    await Promise.resolve();
    assert.deepEqual(successes, ["openai/gpt-5.2-codex"]);
    assert.equal(events.filter((event) => event.type === "done").length, 1);
  });

  it("cancels hung auth, iterator and final result without updating preference", { timeout: 1000 }, async () => {
    for (const stage of ["auth", "iterator", "result"]) {
      const config = buildConfig();
      config.defaults.fallback.firstOutputTimeoutMs = 0;
      const registry = buildRegistry([anthropicModel]);
      if (stage === "auth") registry.getApiKeyAndHeaders = () => new Promise(() => {});
      let successes = 0;
      const cb = new ModelCircuitBreaker();
      const router = createGroupStreamRouter({
        getConfig: () => config, getRegistry: () => registry, circuitBreaker: cb,
        createEventStream: createLocalEventStream,
        onRouteSuccess: () => { successes++; },
        streamSimple: () => stage === "iterator" ? createLocalEventStream() : {
          async *[Symbol.asyncIterator]() {},
          result: () => new Promise(() => {}), push() {}, end() {},
        },
      });
      const controller = new AbortController();
      const stream = router(virtualCodingModel, { messages: [] }, { signal: controller.signal });
      setTimeout(() => controller.abort(), 5);
      await collectEvents(stream);
      assert.equal((await stream.result()).stopReason, "aborted", stage);
      assert.equal(successes, 0);
      assert.equal(cb.getState("anthropic/claude-sonnet-4-5"), undefined);
    }
  });

  it("strips unsupported reasoning option when falling back to a non-reasoning model", async () => {
    const config = buildConfig();
    config.groups.coding!.models = [
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-4.1-mini",
    ];
    const receivedOpts: Array<{ model: string; reasoning?: string }> = [];

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel, openaiCompletionsModel], true),
      circuitBreaker: new ModelCircuitBreaker(),
      createEventStream: createLocalEventStream,
      streamSimple: (model, _ctx, opts) => {
        receivedOpts.push({ model: model.id, reasoning: opts?.reasoning });
        const s = createLocalEventStream();
        queueMicrotask(() => {
          if (model.id === "claude-sonnet-4-5") {
            const err = makeAssistantMessage(model, "", "error", "503 Service Unavailable");
            s.push({ type: "error", reason: "error", error: err });
            s.end(err);
          } else {
            const done = makeAssistantMessage(model, "ok", "stop");
            s.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: done });
            s.push({ type: "done", reason: "stop", message: done });
            s.end(done);
          }
        });
        return s;
      },
    });

    const stream = router(virtualCodingModel, { messages: [] }, { reasoning: "high" });
    await collectEvents(stream);
    const result = await stream.result();

    assert.equal(result.stopReason, "stop");
    assert.equal(receivedOpts[0]?.reasoning, "high");
    assert.equal(receivedOpts[1]?.reasoning, undefined);
  });

  it("stops fallback immediately when error occurs mid-stream (text_delta, thinking_delta, toolcall_start)", async () => {
    const cases: Array<{ name: string; outputEvent: (m: ModelLike) => AssistantMessageEventLike }> = [
      {
        name: "text_delta",
        outputEvent: (m) => ({
          type: "text_delta",
          contentIndex: 0,
          delta: "partial text",
          partial: makeAssistantMessage(m, "partial text"),
        }),
      },
      {
        name: "thinking_delta",
        outputEvent: (m) => ({
          type: "thinking_delta",
          contentIndex: 0,
          delta: "thinking step",
          partial: makeAssistantMessage(m, ""),
        }),
      },
      {
        name: "toolcall_start",
        outputEvent: (m) => ({
          type: "toolcall_start",
          contentIndex: 0,
          toolName: "read_file",
          partial: makeAssistantMessage(m, ""),
        }),
      },
    ];

    for (const tc of cases) {
      const config = buildConfig();
      const cb = new ModelCircuitBreaker();
      const attempted: string[] = [];

      const router = createGroupStreamRouter({
        getConfig: () => config,
        getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
        circuitBreaker: cb,
        createEventStream: createLocalEventStream,
        streamSimple: (model) => {
          attempted.push(`${model.provider}/${model.id}`);
          const s = createLocalEventStream();
          queueMicrotask(() => {
            s.push({ type: "start", partial: makeAssistantMessage(model, "") });
            s.push(tc.outputEvent(model));
            const err = makeAssistantMessage(
              model,
              "",
              "error",
              `Stream disconnect after ${tc.name}`,
            );
            s.push({ type: "error", reason: "error", error: err });
            s.end(err);
          });
          return s;
        },
      });

      const stream = router(virtualCodingModel, { messages: [] });
      await collectEvents(stream);
      const result = await stream.result();

      // MUST NOT switch to candidate 2!
      assert.deepEqual(
        attempted,
        ["anthropic/claude-sonnet-4-5"],
        `Should not fallback after ${tc.name}`,
      );
      assert.equal(result.stopReason, "error");
      assert.equal(cb.getState("anthropic/claude-sonnet-4-5")?.consecutiveFailures, 1);
    }
  });

  it("handles user abort without triggering fallback or circuit breaker failure", async () => {
    const config = buildConfig();
    const cb = new ModelCircuitBreaker();
    const controller = new AbortController();
    const attempted: string[] = [];
    let successCount = 0;

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: cb,
      createEventStream: createLocalEventStream,
      onRouteSuccess: () => { successCount += 1; },
      streamSimple: (model, _ctx, opts) => {
        attempted.push(`${model.provider}/${model.id}`);
        const s = createLocalEventStream();
        opts?.signal?.addEventListener("abort", () => {
          const aborted = makeAssistantMessage(model, "", "aborted", "User cancelled");
          s.push({ type: "error", reason: "aborted", error: aborted });
          s.end(aborted);
        });
        return s;
      },
    });

    const stream = router(virtualCodingModel, { messages: [] }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 15);
    await collectEvents(stream);
    const result = await stream.result();

    assert.equal(result.stopReason, "aborted");
    assert.deepEqual(attempted, ["anthropic/claude-sonnet-4-5"]);
    assert.equal(cb.getState("anthropic/claude-sonnet-4-5"), undefined);
    assert.equal(successCount, 0);
  });

  it("filters ignorePatterns (default: no circuit count & no fallback; configurable override)", async () => {
    // 1. Default behavior: 400 invalid_request_error -> no fallback, no circuit failure
    const configDefault = buildConfig();
    const cbDefault = new ModelCircuitBreaker();
    const attemptedDefault: string[] = [];

    const routerDefault = createGroupStreamRouter({
      getConfig: () => configDefault,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: cbDefault,
      createEventStream: createLocalEventStream,
      streamSimple: (model) => {
        attemptedDefault.push(`${model.provider}/${model.id}`);
        const s = createLocalEventStream();
        queueMicrotask(() => {
          const err = makeAssistantMessage(
            model,
            "",
            "error",
            "HTTP 400 invalid_request_error: bad tool schema",
          );
          s.push({ type: "error", reason: "error", error: err });
          s.end(err);
        });
        return s;
      },
    });

    const s1 = routerDefault(virtualCodingModel, { messages: [] });
    await collectEvents(s1);
    const r1 = await s1.result();
    assert.equal(r1.stopReason, "error");
    assert.deepEqual(attemptedDefault, ["anthropic/claude-sonnet-4-5"]);
    assert.equal(cbDefault.getState("anthropic/claude-sonnet-4-5"), undefined);

    // 2. Custom ignoreBehavior: { countCircuit: false, fallback: true }
    const configCustom = buildConfig();
    configCustom.defaults.fallback.ignoreBehavior = {
      countCircuit: false,
      fallback: true,
    };
    const cbCustom = new ModelCircuitBreaker();
    const attemptedCustom: string[] = [];

    const routerCustom = createGroupStreamRouter({
      getConfig: () => configCustom,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: cbCustom,
      createEventStream: createLocalEventStream,
      streamSimple: (model) => {
        attemptedCustom.push(`${model.provider}/${model.id}`);
        const s = createLocalEventStream();
        queueMicrotask(() => {
          if (model.provider === "anthropic") {
            const err = makeAssistantMessage(model, "", "error", "HTTP 400 invalid_request_error");
            s.push({ type: "error", reason: "error", error: err });
            s.end(err);
          } else {
            const done = makeAssistantMessage(model, "recovered", "stop");
            s.push({ type: "text_delta", contentIndex: 0, delta: "recovered", partial: done });
            s.push({ type: "done", reason: "stop", message: done });
            s.end(done);
          }
        });
        return s;
      },
    });

    const s2 = routerCustom(virtualCodingModel, { messages: [] });
    await collectEvents(s2);
    const r2 = await s2.result();
    assert.equal(r2.stopReason, "stop");
    assert.deepEqual(attemptedCustom, [
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-5.2-codex",
    ]);
    assert.equal(cbCustom.getState("anthropic/claude-sonnet-4-5"), undefined);
  });

  it("triggers fallback on first-output timeout and counts failure in circuit breaker", async () => {
    const config = buildConfig();
    config.defaults.fallback.firstOutputTimeoutMs = 40;
    const cb = new ModelCircuitBreaker();

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: cb,
      createEventStream: createLocalEventStream,
      streamSimple: (model, _ctx, opts) => {
        const s = createLocalEventStream();
        if (model.provider === "anthropic") {
          // Hang until attempt signal aborts via firstOutputTimeoutMs
          opts?.signal?.addEventListener("abort", () => {
            const err = makeAssistantMessage(model, "", "aborted", "Timed out");
            s.push({ type: "error", reason: "aborted", error: err });
            s.end(err);
          });
        } else {
          queueMicrotask(() => {
            const done = makeAssistantMessage(model, "fast fallback", "stop");
            s.push({ type: "text_delta", contentIndex: 0, delta: "fast fallback", partial: done });
            s.push({ type: "done", reason: "stop", message: done });
            s.end(done);
          });
        }
        return s;
      },
    });

    const s = router(virtualCodingModel, { messages: [] });
    await collectEvents(s);
    const res = await s.result();

    assert.equal(res.stopReason, "stop");
    assert.equal(res.provider, "openai");
    assert.equal(cb.getState("anthropic/claude-sonnet-4-5")?.consecutiveFailures, 1);
  });

  it("routes and falls back across protocols using bare model ID and regex selectors", async () => {
    const config = buildConfig();
    config.groups.coding!.models = [
      "claude-sonnet-4-5", // bare model ID -> resolves to anthropic/claude-sonnet-4-5
      "/^gpt-5\\./i", // regex -> resolves to openai/gpt-5.2-codex
      "regex:mini$", // regex: prefix -> resolves to openai/gpt-4.1-mini
    ];

    const cb = new ModelCircuitBreaker();
    const attempted: string[] = [];

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () =>
        buildRegistry([anthropicModel, openaiResponsesModel, openaiCompletionsModel]),
      circuitBreaker: cb,
      createEventStream: createLocalEventStream,
      streamSimple: (model) => {
        attempted.push(`${model.provider}/${model.id}`);
        const s = createLocalEventStream();
        queueMicrotask(() => {
          if (model.id !== "gpt-4.1-mini") {
            const err = makeAssistantMessage(model, "", "error", "HTTP 503 Unavailable");
            s.push({ type: "error", reason: "error", error: err });
            s.end(err);
          } else {
            const done = makeAssistantMessage(model, "matched via regex", "stop");
            s.push({
              type: "text_delta",
              contentIndex: 0,
              delta: "matched via regex",
              partial: done,
            });
            s.push({ type: "done", reason: "stop", message: done });
            s.end(done);
          }
        });
        return s;
      },
    });

    const stream = router(virtualCodingModel, { messages: [] });
    await collectEvents(stream);
    const result = await stream.result();

    assert.deepEqual(attempted, [
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-5.2-codex",
      "openai/gpt-4.1-mini",
    ]);
    assert.equal(result.stopReason, "stop");
    assert.equal(result.model, "gpt-4.1-mini");
    assert.equal(cb.getState("anthropic/claude-sonnet-4-5")?.consecutiveFailures, 1);
    assert.equal(cb.getState("openai/gpt-5.2-codex")?.consecutiveFailures, 1);
    assert.equal(cb.getState("openai/gpt-4.1-mini")?.consecutiveFailures, 0);
  });

  it("passes through the exact last upstream error when all invoked models in a group fail", async () => {
    const config = buildConfig();
    const cb = new ModelCircuitBreaker();
    let allFailedCalled = 0;

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () =>
        buildRegistry([anthropicModel, openaiResponsesModel, openaiCompletionsModel]),
      circuitBreaker: cb,
      createEventStream: createLocalEventStream,
      onAllFailed: () => {
        allFailedCalled += 1;
      },
      streamSimple: (model) => {
        const s = createLocalEventStream();
        queueMicrotask(() => {
          const messageByModel: Record<string, string> = {
            "claude-sonnet-4-5": "HTTP 429 Anthropic rate limit",
            "gpt-5.2-codex": "HTTP 503 OpenAI responses overloaded",
            "gpt-4.1-mini": "HTTP 502 Bad Gateway from final fallback",
          };
          const err = makeAssistantMessage(
            model,
            "",
            "error",
            messageByModel[model.id] ?? "unknown",
          );
          s.push({ type: "error", reason: "error", error: err });
          s.end(err);
        });
        return s;
      },
    });

    const stream = router(virtualCodingModel, { messages: [] });
    const events = await collectEvents(stream);
    const result = await stream.result();

    assert.equal(allFailedCalled, 1);
    assert.equal(result.stopReason, "error");
    assert.equal(result.provider, "openai");
    assert.equal(result.model, "gpt-4.1-mini");
    assert.equal(result.api, "openai-completions");
    assert.equal(result.errorMessage, "HTTP 502 Bad Gateway from final fallback");

    const errorEvents = events.filter((e) => e.type === "error");
    assert.equal(errorEvents.length, 1);
  });

  it("passes through thrown error of last failed call even if later candidates are skipped, and summarizes when zero calls occur", async () => {
    const config = buildConfig();
    config.groups.coding!.models = [
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-5.2-codex",
    ];
    const cb = new ModelCircuitBreaker();
    // Put second model in cooldown so only first is invoked
    cb.recordFailure("openai/gpt-5.2-codex", "prev err", config.defaults.circuitBreaker);
    cb.recordFailure("openai/gpt-5.2-codex", "prev err", config.defaults.circuitBreaker);

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: cb,
      createEventStream: createLocalEventStream,
      streamSimple: () => {
        throw new Error("ECONNRESET: upstream socket closed");
      },
    });

    // Attempt 1: anthropic throws (1/2), openai is skipped (cooldown) -> passthrough anthropic's error
    const s1 = router(virtualCodingModel, { messages: [] });
    await collectEvents(s1);
    const r1 = await s1.result();
    assert.equal(r1.stopReason, "error");
    assert.equal(r1.provider, "anthropic");
    assert.equal(r1.model, "claude-sonnet-4-5");
    assert.equal(r1.errorMessage, "ECONNRESET: upstream socket closed");

    // Attempt 2: anthropic throws (2/2 -> trips circuit) -> passthrough anthropic's error
    const s2 = router(virtualCodingModel, { messages: [] });
    await collectEvents(s2);
    const r2 = await s2.result();
    assert.equal(r2.errorMessage, "ECONNRESET: upstream socket closed");

    // Attempt 3: BOTH models are now in cooldown (0 invocations) -> structured summary error
    const s3 = router(virtualCodingModel, { messages: [] });
    await collectEvents(s3);
    const r3 = await s3.result();
    assert.equal(r3.stopReason, "error");
    assert.ok(r3.errorMessage?.includes("All candidate models in group"));
    assert.ok(r3.errorMessage?.includes("[cooldown]"));
  });

  it("disables per-model retries by default and waits fallbackDelayMs (default 100ms) before next candidate", async () => {
    const config = createDefaultConfig();
    config.groups = {
      coding: {
        id: "coding",
        name: "Coding",
        models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2-codex"],
      },
    };

    const callTimestamps: Array<{
      model: string;
      at: number;
      maxRetries?: number;
      maxRetryDelayMs?: number;
    }> = [];

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: new ModelCircuitBreaker(),
      createEventStream: createLocalEventStream,
      streamSimple: (model, _ctx, opts) => {
        callTimestamps.push({
          model: model.id,
          at: Date.now(),
          maxRetries: opts?.maxRetries,
          maxRetryDelayMs: opts?.maxRetryDelayMs,
        });
        const s = createLocalEventStream();
        queueMicrotask(() => {
          if (model.provider === "anthropic") {
            const err = makeAssistantMessage(model, "", "error", "HTTP 429 rate limited");
            s.push({ type: "error", reason: "error", error: err });
            s.end(err);
          } else {
            const done = makeAssistantMessage(model, "ok after delay", "stop");
            s.push({ type: "text_delta", contentIndex: 0, delta: "ok after delay", partial: done });
            s.push({ type: "done", reason: "stop", message: done });
            s.end(done);
          }
        });
        return s;
      },
    });

    const stream = router(virtualCodingModel, { messages: [] });
    await collectEvents(stream);
    const result = await stream.result();

    assert.equal(result.stopReason, "stop");
    assert.equal(callTimestamps.length, 2);
    // Verify per-model retries are disabled by default (maxRetries: 0, maxRetryDelayMs: 0)
    assert.equal(callTimestamps[0]?.maxRetries, 0);
    assert.equal(callTimestamps[0]?.maxRetryDelayMs, 0);
    assert.equal(callTimestamps[1]?.maxRetries, 0);
    assert.equal(callTimestamps[1]?.maxRetryDelayMs, 0);
    // Verify default 100ms interval elapsed between candidate 1 failure and candidate 2 invocation
    const elapsedMs = callTimestamps[1]!.at - callTimestamps[0]!.at;
    assert.ok(elapsedMs >= 85, `Expected >= 85ms delay between candidates, got ${elapsedMs}ms`);
  });

  it("cancels cleanly if caller aborts during fallbackDelayMs without invoking next candidate", async () => {
    const config = buildConfig();
    config.defaults.fallback.fallbackDelayMs = 200;
    const controller = new AbortController();
    const attempted: string[] = [];

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: new ModelCircuitBreaker(),
      createEventStream: createLocalEventStream,
      streamSimple: (model) => {
        attempted.push(model.id);
        const s = createLocalEventStream();
        queueMicrotask(() => {
          const err = makeAssistantMessage(model, "", "error", "HTTP 503");
          s.push({ type: "error", reason: "error", error: err });
          s.end(err);
          // Abort while waiting during the 200ms fallback delay
          setTimeout(() => controller.abort(), 30);
        });
        return s;
      },
    });

    const stream = router(virtualCodingModel, { messages: [] }, { signal: controller.signal });
    await collectEvents(stream);
    const result = await stream.result();

    assert.equal(result.stopReason, "aborted");
    assert.deepEqual(attempted, ["claude-sonnet-4-5"]);
  });

  it("emits a clean error stream instead of unhandled rejection when getRegistry throws synchronously", async () => {
    const config = buildConfig();
    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => {
        throw new Error(
          "This extension ctx is stale after session replacement or reload.",
        );
      },
      circuitBreaker: new ModelCircuitBreaker(),
      createEventStream: createLocalEventStream,
      streamSimple: () => {
        throw new Error("should not reach upstream streamSimple");
      },
    });

    const stream = router(virtualCodingModel, { messages: [] });
    const events = await collectEvents(stream);
    const result = await stream.result();

    assert.equal(events.at(-1)?.type, "error");
    assert.equal(result.stopReason, "error");
    assert.ok(result.errorMessage?.includes("extension ctx is stale"));
  });

  it("short-circuits already-aborted requests before calling getRegistry or getConfig", async () => {
    let registryCalled = false;
    let configCalled = false;
    const controller = new AbortController();
    controller.abort();

    const router = createGroupStreamRouter({
      getConfig: () => {
        configCalled = true;
        return buildConfig();
      },
      getRegistry: () => {
        registryCalled = true;
        throw new Error("This extension ctx is stale after session replacement or reload.");
      },
      circuitBreaker: new ModelCircuitBreaker(),
      createEventStream: createLocalEventStream,
    });

    const stream = router(
      virtualCodingModel,
      { messages: [] },
      { signal: controller.signal },
    );
    const events = await collectEvents(stream);
    const result = await stream.result();

    assert.equal(configCalled, false);
    assert.equal(registryCalled, false);
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(result.stopReason, "aborted");
  });

  it("does not abort healthy stream or trip circuit breaker when observer callbacks throw", async () => {
    const config = buildConfig();
    const cb = new ModelCircuitBreaker();

    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([anthropicModel, openaiResponsesModel]),
      circuitBreaker: cb,
      createEventStream: createLocalEventStream,
      onRouteActive: () => {
        throw new Error("This extension ctx is stale after session replacement or reload.");
      },
      onFallback: () => {
        throw new Error("This extension ctx is stale after session replacement or reload.");
      },
      onCircuitTrip: () => {
        throw new Error("This extension ctx is stale after session replacement or reload.");
      },
      streamSimple: (model) => {
        const s = createLocalEventStream();
        queueMicrotask(() => {
          if (model.provider === "anthropic") {
            const err = makeAssistantMessage(model, "", "error", "HTTP 503");
            s.push({ type: "error", reason: "error", error: err });
            s.end(err);
          } else {
            const done = makeAssistantMessage(model, "recovered", "stop");
            s.push({ type: "text_delta", contentIndex: 0, delta: "recovered", partial: done });
            s.push({ type: "done", reason: "stop", message: done });
            s.end(done);
          }
        });
        return s;
      },
    });

    const stream = router(virtualCodingModel, { messages: [] });
    await collectEvents(stream);
    const result = await stream.result();

    assert.equal(result.stopReason, "stop");
    assert.equal(result.provider, "openai");
    assert.equal(cb.getState("openai/gpt-5.2-codex")?.consecutiveFailures, 0);
  });

  it("matches exact thinking level first and falls back high-to-low per candidate model", async () => {
    const opusMax: ModelLike = {
      ...makeModel("anthropic", "claude-opus-4-6", "anthropic-messages", true),
      thinkingLevelMap: { minimal: null, max: "max" },
    };
    const codexXhigh: ModelLike = {
      ...makeModel("openai", "gpt-5.2-codex", "openai-responses", true),
      thinkingLevelMap: { xhigh: "xhigh" },
    };
    const geminiStandard: ModelLike = makeModel(
      "google",
      "gemini-2.5-pro",
      "google-generative-ai",
      true,
    );
    const mediumOnly: ModelLike = {
      ...makeModel("custom", "medium-only", "openai-responses", true),
      thinkingLevelMap: { minimal: null, low: null, high: null },
    };

    // Unit checks on direct matcher
    assert.equal(resolveCandidateThinkingLevel(opusMax, "max"), "max");
    assert.equal(resolveCandidateThinkingLevel(codexXhigh, "max"), "xhigh");
    assert.equal(resolveCandidateThinkingLevel(geminiStandard, "max"), "high");
    assert.equal(resolveCandidateThinkingLevel(mediumOnly, "high"), "medium");
    assert.equal(resolveCandidateThinkingLevel(mediumOnly, "low"), "medium");
    assert.equal(resolveCandidateThinkingLevel(opusMax, "off"), "off");
    assert.equal(resolveCandidateThinkingLevel(openaiCompletionsModel, "max"), "off");

    // End-to-end router check: requesting "max" across fallback chain resolves max -> xhigh -> high
    const config = buildConfig();
    config.groups.coding!.models = [
      "anthropic/claude-opus-4-6",
      "openai/gpt-5.2-codex",
      "google/gemini-2.5-pro",
    ];
    const observedReasonings: Array<{ key: string; reasoning: unknown }> = [];
    const router = createGroupStreamRouter({
      getConfig: () => config,
      getRegistry: () => buildRegistry([opusMax, codexXhigh, geminiStandard]),
      circuitBreaker: new ModelCircuitBreaker(),
      createEventStream: createLocalEventStream,
      streamSimple: (model, _ctx, opts) => {
        observedReasonings.push({
          key: `${model.provider}/${model.id}`,
          reasoning: opts?.reasoning,
        });
        if (model.provider === "google") return successfulStream(model);
        const s = createLocalEventStream();
        queueMicrotask(() => {
          const err = makeAssistantMessage(model, "", "error", "HTTP 503");
          s.push({ type: "error", reason: "error", error: err });
          s.end(err);
        });
        return s;
      },
    });

    const stream = router(virtualCodingModel, { messages: [] }, { reasoning: "max" });
    await collectEvents(stream);
    const result = await stream.result();

    assert.equal(result.stopReason, "stop");
    assert.deepEqual(observedReasonings, [
      { key: "anthropic/claude-opus-4-6", reasoning: "max" },
      { key: "openai/gpt-5.2-codex", reasoning: "xhigh" },
      { key: "google/gemini-2.5-pro", reasoning: "high" },
    ]);
  });
});
