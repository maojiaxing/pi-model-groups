import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import modelGroupsExtension from "../extensions/model-groups.js";
import { createLocalEventStream } from "../src/event-stream.js";
import { registerPiModelGroupsExtension } from "../src/index.js";
import { STATUS_BAR_KEY } from "../src/status.js";
import type {
  AssistantMessageLike,
  ExtensionAPILike,
  ExtensionContextLike,
  ModelLike,
  ModelRegistryLike,
  ProviderConfigLike,
  ThinkingLevel,
} from "../src/types.js";

function makeModel(provider: string, id: string, api: string): ModelLike {
  return {
    id,
    name: `${provider}/${id}`,
    api,
    provider,
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  };
}

function makeMessage(
  model: ModelLike,
  text: string,
  stopReason: "stop" | "error" = "stop",
  errorMessage?: string,
): AssistantMessageLike {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 5,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

describe("pi-model-groups full extension integration", () => {
  it("integrates /model registration, hot-reload, cross-group circuit sharing, cooldown re-entry, status bar & notifications", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-groups-int-"));
    const configPath = path.join(dir, "model-groups.json");

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        provider: "group",
        watchDebounceMs: 50,
        showStatusBar: true,
        defaults: {
          thinkingLevel: "medium",
          circuitBreaker: {
            failureThreshold: 2,
            cooldownMs: 10_000,
            decayStrategy: "threshold-edge",
          },
          fallback: {
            firstOutputTimeoutMs: 5_000,
            ignorePatterns: ["\\b400\\b"],
          },
        },
        groups: {
          coding: {
            name: "Coding",
            thinkingLevel: "high",
            models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2-codex"],
          },
          reasoning: {
            name: "Reasoning",
            thinkingLevel: "xhigh",
            models: ["anthropic/claude-sonnet-4-5", "google/gemini-2.5-pro"],
          },
        },
      }),
      "utf-8",
    );

    const anthropic = makeModel("anthropic", "claude-sonnet-4-5", "anthropic-messages");
    const openai = makeModel("openai", "gpt-5.2-codex", "openai-responses");
    const google = makeModel("google", "gemini-2.5-pro", "google-generative-ai");

    const handlers = new Map<string, Array<(event: any, ctx: ExtensionContextLike) => unknown>>();
    const registeredProviders = new Map<string, ProviderConfigLike>();
    const thinkingHistory: ThinkingLevel[] = [];
    const notifications: Array<{ message: string; type?: string }> = [];
    const statusHistory: Array<string | undefined> = [];

    const mockPi: ExtensionAPILike = {
      on(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerProvider(name, cfg) {
        registeredProviders.set(name, cfg);
      },
      unregisterProvider(name) {
        registeredProviders.delete(name);
      },
      setThinkingLevel(level) {
        thinkingHistory.push(level);
      },
    };

    const emitEvent = (name: string, event: any, ctx: ExtensionContextLike) => {
      for (const fn of handlers.get(name) ?? []) {
        fn(event, ctx);
      }
    };

    let clock = 10_000_000;
    let anthropicShouldFail = true;
    const upstreamCalls: string[] = [];

    const controller = registerPiModelGroupsExtension(mockPi, {
      configPath,
      now: () => clock,
      createEventStream: createLocalEventStream,
      streamSimple: (model) => {
        upstreamCalls.push(`${model.provider}/${model.id}`);
        const s = createLocalEventStream();
        queueMicrotask(() => {
          if (model.provider === "anthropic" && anthropicShouldFail) {
            const err = makeMessage(model, "", "error", "HTTP 503 Overloaded");
            s.push({ type: "error", reason: "error", error: err });
            s.end(err);
          } else {
            const done = makeMessage(model, `reply from ${model.id}`, "stop");
            s.push({ type: "text_delta", contentIndex: 0, delta: `reply from ${model.id}`, partial: done });
            s.push({ type: "done", reason: "stop", message: done });
            s.end(done);
          }
        });
        return s;
      },
    });

    try {
      // 1. Registered synchronously at startup (no custom slash commands)
      const groupProvider = registeredProviders.get("group");
      assert.ok(groupProvider);
      assert.deepEqual(
        groupProvider.models?.map((m) => m.id),
        ["coding", "reasoning"],
      );

      const virtualCoding: ModelLike = {
        ...groupProvider.models![0]!,
        provider: "group",
        api: groupProvider.api!,
      };
      const virtualReasoning: ModelLike = {
        ...groupProvider.models![1]!,
        provider: "group",
        api: groupProvider.api!,
      };

      const ctx: ExtensionContextLike = {
        hasUI: true,
        model: virtualCoding,
        modelRegistry: {
          find: (p, id) =>
            [anthropic, openai, google].find((m) => m.provider === p && m.id === id),
          getAll: () => [anthropic, openai, google],
          getApiKeyAndHeaders: async (m) => ({ ok: true, apiKey: `key-${m.provider}` }),
        },
        ui: {
          notify: (message, type) => notifications.push({ message, type }),
          setStatus: (key, text) => {
            if (key === STATUS_BAR_KEY) statusHistory.push(text);
          },
        },
      };

      // 2. session_start aggregates capabilities, sets thinkingLevel, updates status bar
      emitEvent("session_start", {}, ctx);
      assert.equal(thinkingHistory.at(-1), "high");
      assert.ok(statusHistory.at(-1)?.includes("◈ group/coding → ready (2)"));
      assert.ok(statusHistory.at(-1)?.includes("open: 0"));

      // 3. Request 1 on group/coding: anthropic fails (1/2) -> seamlessly falls back to openai
      const s1 = registeredProviders.get("group")!.streamSimple!(virtualCoding, { messages: [] });
      for await (const _ of s1) { /* drain */ }
      const r1 = await s1.result();
      assert.equal(r1.provider, "openai");
      assert.ok(statusHistory.at(-1)?.includes("◈ group/coding → openai/gpt-5.2-codex"));
      assert.ok(
        notifications.some((n) =>
          n.message.includes("‹ anthropic/claude-sonnet-4-5  × 503") &&
          n.message.includes("› openai/gpt-5.2-codex"),
        ),
      );

      // 4. Request 2 on group/coding: anthropic fails (2/2) -> TRIPS CIRCUIT!
      const s2 = registeredProviders.get("group")!.streamSimple!(virtualCoding, { messages: [] });
      for await (const _ of s2) { /* drain */ }
      assert.equal((await s2.result()).provider, "openai");
      assert.ok(statusHistory.at(-1)?.includes("open: 1"));
      assert.ok(
        notifications.some(
          (n) =>
            n.type === "warning" &&
            n.message.includes("◈ model-groups · circuit open: anthropic/claude-sonnet-4-5"),
        ),
      );

      // 5. Switch to group/reasoning: shares global circuit state -> skips anthropic directly!
      ctx.model = virtualReasoning;
      emitEvent("model_select", { model: virtualReasoning }, ctx);
      assert.equal(thinkingHistory.at(-1), "xhigh");

      const callsBefore = upstreamCalls.length;
      const s3 = registeredProviders.get("group")!.streamSimple!(virtualReasoning, { messages: [] });
      for await (const _ of s3) { /* drain */ }
      const r3 = await s3.result();
      assert.equal(r3.provider, "google");
      // Confirm anthropic was NOT called at all during cooldown
      assert.deepEqual(upstreamCalls.slice(callsBefore), ["google/gemini-2.5-pro"]);

      // 6. Cooldown expires (no probe sent!), anthropic recovers and re-enters active pool
      clock += 10_000;
      anthropicShouldFail = false;
      const callsBeforeRecovery = upstreamCalls.length;
      const s4 = registeredProviders.get("group")!.streamSimple!(virtualReasoning, { messages: [] });
      for await (const _ of s4) { /* drain */ }
      const r4 = await s4.result();
      assert.equal(r4.provider, "anthropic");
      assert.deepEqual(upstreamCalls.slice(callsBeforeRecovery), [
        "anthropic/claude-sonnet-4-5",
      ]);
      assert.ok(statusHistory.at(-1)?.includes("◈ group/reasoning → anthropic/claude-sonnet-4-5"));
      assert.ok(statusHistory.at(-1)?.includes("open: 0"));
      assert.equal(
        controller.getCircuitBreaker().getState("anthropic/claude-sonnet-4-5")?.consecutiveFailures,
        0,
      );

      // 7. Hot-reload config file adds a new group without any slash command
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          provider: "group",
          watchDebounceMs: 50,
          groups: {
            coding: { models: ["anthropic/claude-sonnet-4-5"] },
            "hot-added": { models: ["openai/gpt-5.2-codex"] },
          },
        }),
        "utf-8",
      );
      await new Promise((r) => setTimeout(r, 180));
      assert.deepEqual(
        registeredProviders.get("group")?.models?.map((m) => m.id),
        ["coding", "hot-added"],
      );
      assert.ok(
        notifications.some((n) => n.message.includes("◈ model-groups · reloaded group")),
      );
      // Hot-reloaded config omits showStatusBar (default: false) -> footer status bar is hidden
      assert.equal(statusHistory.at(-1), undefined);

      // 8. Switching to a non-group model clears the status bar
      ctx.model = anthropic;
      emitEvent("model_select", { model: anthropic }, ctx);
      assert.equal(statusHistory.at(-1), undefined);

      // 9. Clean shutdown unregisters provider and stops timers/watcher
      emitEvent("session_shutdown", {}, ctx);
      assert.equal(registeredProviders.has("group"), false);
    } finally {
      controller.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles stale ExtensionContext and stale ExtensionAPI after session replacement or reload without uncaught exceptions", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-groups-stale-"));
    const configPath = path.join(dir, "model-groups.json");

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        provider: "group",
        watchDebounceMs: 30,
        showStatusBar: true,
        groups: {
          coding: {
            name: "Coding",
            models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2-codex"],
          },
        },
      }),
      "utf-8",
    );

    const anthropic = makeModel("anthropic", "claude-sonnet-4-5", "anthropic-messages");
    const openai = makeModel("openai", "gpt-5.2-codex", "openai-responses");

    const staleErrorMessage =
      "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().";

    let stale = false;
    const assertActive = () => {
      if (stale) {
        throw new Error(staleErrorMessage);
      }
    };

    const handlers = new Map<string, Array<(event: any, ctx: ExtensionContextLike) => unknown>>();
    const registeredProviders = new Map<string, ProviderConfigLike>();

    const mockPi: ExtensionAPILike = {
      on(event, handler) {
        assertActive();
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerProvider(name, cfg) {
        assertActive();
        registeredProviders.set(name, cfg);
      },
      unregisterProvider(name) {
        assertActive();
        registeredProviders.delete(name);
      },
      setThinkingLevel() {
        assertActive();
      },
    };

    const emitEvent = (name: string, event: any, ctx: ExtensionContextLike) => {
      for (const fn of handlers.get(name) ?? []) {
        fn(event, ctx);
      }
    };

    const registry: ModelRegistryLike = {
      find: (p, id) =>
        [anthropic, openai].find((m) => m.provider === p && m.id === id),
      getAll: () => [anthropic, openai],
      getApiKeyAndHeaders: async (m) => ({ ok: true, apiKey: `key-${m.provider}` }),
    };

    let currentModel: ModelLike | undefined;
    const guardedCtx: ExtensionContextLike = {
      get hasUI() {
        assertActive();
        return true;
      },
      get model() {
        assertActive();
        return currentModel;
      },
      get modelRegistry() {
        assertActive();
        return registry;
      },
      get ui() {
        assertActive();
        return {
          notify: () => assertActive(),
          setStatus: () => assertActive(),
        };
      },
    };

    const controller = registerPiModelGroupsExtension(mockPi, {
      configPath,
      createEventStream: createLocalEventStream,
      streamSimple: (model) => {
        const s = createLocalEventStream();
        queueMicrotask(() => {
          const done = makeMessage(model, "ok", "stop");
          s.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: done });
          s.push({ type: "done", reason: "stop", message: done });
          s.end(done);
        });
        return s;
      },
    });

    try {
      const initialProvider = registeredProviders.get("group");
      assert.ok(initialProvider?.streamSimple);
      const virtualCoding: ModelLike = {
        ...initialProvider.models![0]!,
        provider: "group",
        api: initialProvider.api!,
      };
      currentModel = virtualCoding;

      emitEvent("session_start", {}, guardedCtx);
      const activeStreamSimple = registeredProviders.get("group")!.streamSimple!;

      // Case 1: Runner invalidated directly (without session_shutdown)
      stale = true;

      // Calling streamSimple on the captured provider must NOT throw or reject unhandled
      const s1 = activeStreamSimple(virtualCoding, { messages: [] });
      for await (const _ of s1) { /* drain */ }
      const r1 = await s1.result();
      assert.equal(r1.stopReason, "error");
      assert.ok(r1.errorMessage?.includes("modelRegistry is unavailable"));

      // Already-aborted request returns aborted cleanly
      const abortCtrl = new AbortController();
      abortCtrl.abort();
      const s2 = activeStreamSimple(
        virtualCoding,
        { messages: [] },
        { signal: abortCtrl.signal },
      );
      for await (const _ of s2) { /* drain */ }
      const r2 = await s2.result();
      assert.equal(r2.stopReason, "aborted");

      // Config reload / watcher after stale must not throw uncaught exception
      assert.doesNotThrow(() => controller.reloadNow());
      assert.doesNotThrow(() => emitEvent("session_shutdown", {}, guardedCtx));
    } finally {
      controller.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates provider routing and circuit state across independent ModelRuntimes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-groups-runtime-isolation-"));
    const configA = path.join(dir, "a.json");
    const configB = path.join(dir, "b.json");
    fs.writeFileSync(configA, JSON.stringify({
      provider: "group",
      defaults: { circuitBreaker: { failureThreshold: 1, cooldownMs: 10_000 } },
      groups: { coding: { models: ["anthropic/claude-sonnet-4-5"] } },
    }));
    fs.writeFileSync(configB, JSON.stringify({
      provider: "group",
      defaults: { circuitBreaker: { failureThreshold: 1, cooldownMs: 10_000 } },
      groups: { coding: { models: ["openai/gpt-5.2-codex"] } },
    }));

    const anthropic = makeModel("anthropic", "claude-sonnet-4-5", "anthropic-messages");
    const openai = makeModel("openai", "gpt-5.2-codex", "openai-responses");
    const makeHost = (sessionId: string, runtime: object, model: ModelLike) => {
      const providers = new Map<string, ProviderConfigLike>();
      const handlers = new Map<string, Array<(event: any, ctx: ExtensionContextLike) => unknown>>();
      const pi: ExtensionAPILike = {
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
        registerProvider(name, provider) { providers.set(name, provider); },
        unregisterProvider(name) { providers.delete(name); },
      };
      const ctx: ExtensionContextLike = {
        hasUI: false,
        modelRegistry: {
          runtime,
          find: (provider, id) => provider === model.provider && id === model.id ? model : undefined,
          getAll: () => [model],
          getApiKeyAndHeaders: async () => ({ ok: true }),
        } as ModelRegistryLike & { runtime: object },
        sessionManager: { getSessionId: () => sessionId },
      };
      const emit = (name: string) => {
        for (const handler of handlers.get(name) ?? []) handler({}, ctx);
      };
      return { pi, ctx, providers, emit };
    };

    const hostA = makeHost("same-session", {}, anthropic);
    const hostB = makeHost("same-session", {}, openai);
    const controllerA = registerPiModelGroupsExtension(hostA.pi, {
      configPath: configA,
      enableWatcher: false,
      createEventStream: createLocalEventStream,
      streamSimple: (model) => {
        const stream = createLocalEventStream();
        queueMicrotask(() => {
          const err = makeMessage(model, "", "error", "503 unavailable");
          stream.push({ type: "error", reason: "error", error: err });
          stream.end(err);
        });
        return stream;
      },
    });
    const controllerB = registerPiModelGroupsExtension(hostB.pi, {
      configPath: configB,
      enableWatcher: false,
      createEventStream: createLocalEventStream,
      streamSimple: (model) => {
        const stream = createLocalEventStream();
        queueMicrotask(() => {
          const done = makeMessage(model, "runtime B", "stop");
          stream.push({ type: "text_delta", contentIndex: 0, delta: "runtime B", partial: done });
          stream.push({ type: "done", reason: "stop", message: done });
          stream.end(done);
        });
        return stream;
      },
    });

    const run = async (host: typeof hostA) => {
      const provider = host.providers.get("group")!;
      const virtual: ModelLike = {
        ...provider.models![0]!,
        provider: "group",
        api: provider.api!,
      };
      const stream = provider.streamSimple!(virtual, { messages: [] }, {
        sessionId: host.ctx.sessionManager!.getSessionId(),
      });
      for await (const _ of stream) { /* drain */ }
      return { result: await stream.result() };
    };

    try {
      hostA.emit("session_start");
      hostB.emit("session_start");
      const resultA = await run(hostA);
      const resultB = await run(hostB);
      assert.equal(resultA.result.stopReason, "error");
      assert.equal(resultB.result.stopReason, "stop");
      assert.equal(resultB.result.provider, "openai");
      assert.equal(controllerA.getCircuitBreaker().getState("anthropic/claude-sonnet-4-5")?.consecutiveFailures, 1);
      assert.equal(controllerB.getCircuitBreaker().getState("anthropic/claude-sonnet-4-5"), undefined);

      fs.writeFileSync(configA, "{");
      const invalidReload = controllerA.reloadNow();
      assert.equal(invalidReload.reason, "invalid_json");
      assert.deepEqual(Object.keys(controllerA.getConfig().groups), ["coding"]);

      controllerA.dispose();
      const resultBAfterDispose = await run(hostB);
      assert.equal(resultBAfterDispose.result.stopReason, "stop");
    } finally {
      controllerA.dispose();
      controllerB.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes the Pi extension entrypoint via extensions/model-groups.ts", () => {
    const registeredProviders = new Map<string, ProviderConfigLike>();
    const handlers = new Map<string, Array<(event: any, ctx: ExtensionContextLike) => unknown>>();

    const mockPi: ExtensionAPILike = {
      on(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerProvider(name, cfg) {
        registeredProviders.set(name, cfg);
      },
      unregisterProvider(name) {
        registeredProviders.delete(name);
      },
    };

    modelGroupsExtension(mockPi);

    assert.equal(registeredProviders.size, 1);
    assert.ok(handlers.has("session_start"));
    assert.ok(handlers.has("session_shutdown"));

    // Cleanly tear down via session_shutdown
    for (const fn of handlers.get("session_shutdown") ?? []) {
      fn({}, {} as ExtensionContextLike);
    }
    assert.equal(registeredProviders.size, 0);
  });

  it("keeps parent routing, circuit breaker, and UI working when in-process subagents (pi-tachikoma) share ModelRuntime and close", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-groups-subagent-"));
    const configPath = path.join(dir, "model-groups.json");

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        provider: "pokemon",
        watchDebounceMs: 50,
        showStatusBar: true,
        defaults: {
          circuitBreaker: { failureThreshold: 1, cooldownMs: 60_000 },
        },
        groups: {
          pichu: {
            name: "Pichu",
            models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2-codex"],
          },
          raichu: {
            name: "Raichu",
            models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2-codex"],
          },
        },
      }),
      "utf-8",
    );

    const anthropic = makeModel("anthropic", "claude-sonnet-4-5", "anthropic-messages");
    const openai = makeModel("openai", "gpt-5.2-codex", "openai-responses");

    // Shared ModelRuntime backing parent + in-process child sessions (matches pi-tachikoma session-factory.ts)
    const sharedModelRuntime = { id: "parent-model-runtime" };
    const sharedProviders = new Map<string, ProviderConfigLike>();

    const makeSessionHost = (options: { hasUI: boolean; sessionId: string }) => {
      let stale = false;
      const staleErr =
        "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().";
      const assertActive = () => {
        if (stale) throw new Error(staleErr);
      };

      const handlers = new Map<string, Array<(event: any, ctx: ExtensionContextLike) => unknown>>();
      const statusHistory: Array<string | undefined> = [];
      const notifications: Array<{ message: string; type?: string }> = [];

      const pi: ExtensionAPILike = {
        on(event, handler) {
          assertActive();
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
        registerProvider(name, cfg) {
          assertActive();
          sharedProviders.set(name, cfg);
        },
        unregisterProvider(name) {
          assertActive();
          sharedProviders.delete(name);
        },
      };

      const registry = {
        runtime: sharedModelRuntime,
        find: (p: string, id: string) =>
          [anthropic, openai].find((m) => m.provider === p && m.id === id),
        getAll: () => [anthropic, openai],
        getApiKeyAndHeaders: async (m: ModelLike) => ({
          ok: true as const,
          apiKey: `key-${m.provider}`,
        }),
      } as ModelRegistryLike & { runtime: object };

      let activeModel: ModelLike | undefined;
      const ctx: ExtensionContextLike = {
        get hasUI() {
          assertActive();
          return options.hasUI;
        },
        get model() {
          assertActive();
          return activeModel;
        },
        get modelRegistry() {
          assertActive();
          return registry;
        },
        sessionManager: {
          getSessionId: () => options.sessionId,
        },
        get ui() {
          assertActive();
          return options.hasUI
            ? {
                notify: (message: string, type?: string) => {
                  assertActive();
                  notifications.push({ message, type });
                },
                setStatus: (key: string, text: string | undefined) => {
                  assertActive();
                  if (key === STATUS_BAR_KEY) statusHistory.push(text);
                },
              }
            : undefined;
        },
      };

      return {
        pi,
        ctx,
        statusHistory,
        notifications,
        setModel: (m: ModelLike | undefined) => {
          activeModel = m;
        },
        emit: (name: string, event: any = {}) => {
          for (const fn of handlers.get(name) ?? []) {
            fn(event, ctx);
          }
        },
        invalidate: () => {
          stale = true;
        },
      };
    };

    let failAnthropic = false;
    const upstreamCalls: string[] = [];
    const mockStreamSimple = (model: ModelLike) => {
      upstreamCalls.push(`${model.provider}/${model.id}`);
      const s = createLocalEventStream();
      queueMicrotask(() => {
        if (model.provider === "anthropic" && failAnthropic) {
          const err = makeMessage(model, "", "error", "HTTP 503 Overloaded");
          s.push({ type: "error", reason: "error", error: err });
          s.end(err);
        } else {
          const done = makeMessage(model, `reply from ${model.id}`, "stop");
          s.push({ type: "text_delta", contentIndex: 0, delta: `reply from ${model.id}`, partial: done });
          s.push({ type: "done", reason: "stop", message: done });
          s.end(done);
        }
      });
      return s;
    };

    const parent = makeSessionHost({ hasUI: true, sessionId: "parent-session" });
    const child1 = makeSessionHost({ hasUI: false, sessionId: "child-session-1" });
    const child2 = makeSessionHost({ hasUI: false, sessionId: "child-session-2" });

    const parentCtrl = registerPiModelGroupsExtension(parent.pi, {
      configPath,
      enableWatcher: false,
      createEventStream: createLocalEventStream,
      streamSimple: mockStreamSimple,
    });

    try {
      const pichuModel: ModelLike = {
        ...sharedProviders.get("pokemon")!.models!.find((m) => m.id === "pichu")!,
        provider: "pokemon",
        api: sharedProviders.get("pokemon")!.api!,
      };
      const raichuModel: ModelLike = {
        ...sharedProviders.get("pokemon")!.models!.find((m) => m.id === "raichu")!,
        provider: "pokemon",
        api: sharedProviders.get("pokemon")!.api!,
      };

      // 1. Parent starts session with pokemon/pichu
      parent.setModel(pichuModel);
      parent.emit("session_start");
      assert.ok(parent.statusHistory.at(-1)?.includes("◈ pokemon/pichu → ready (2)"));

      // 2. Child #1 loads on the shared ModelRuntime (overwrites "pokemon" provider during load)
      registerPiModelGroupsExtension(child1.pi, {
        configPath,
        enableWatcher: false,
        createEventStream: createLocalEventStream,
        streamSimple: mockStreamSimple,
      });

      // An unbound provider callback must fail closed, even with a known session ID.
      const sPreStart = sharedProviders.get("pokemon")!.streamSimple!(pichuModel, { messages: [] }, {
        sessionId: "parent-session",
      });
      for await (const _ of sPreStart) { /* drain */ }
      assert.equal((await sPreStart.result()).stopReason, "error");

      // 3. Child #1 binds extensions (session_start with hasUI: false and a different model)
      child1.setModel(raichuModel);
      child1.emit("session_start");

      // Child #1 triggers an anthropic failure -> falls back to openai & trips shared circuit breaker
      failAnthropic = true;
      const sChild = sharedProviders.get("pokemon")!.streamSimple!(raichuModel, { messages: [] }, {
        sessionId: "child-session-1",
      });
      for await (const _ of sChild) { /* drain */ }
      const rChild = await sChild.result();
      assert.equal(rChild.stopReason, "stop");
      assert.equal(rChild.provider, "openai");

      // 4. Child #1 finishes: pi-tachikoma closeChildSession disposes child WITHOUT emitting session_shutdown
      child1.invalidate();

      // 5. Parent continues chatting on pokemon/pichu after child1 was invalidated:
      //    - MUST NOT throw stale ctx or fail with "modelRegistry is unavailable"
      //    - MUST respect shared circuit breaker tripped by child1 (skips anthropic directly)
      //    - MUST still render parent's own model (pokemon/pichu) in parent's status bar
      const callsBeforeParent = upstreamCalls.length;
      const sParentAfterChild1 = sharedProviders.get("pokemon")!.streamSimple!(pichuModel, {
        messages: [],
      }, { sessionId: "parent-session" });
      for await (const _ of sParentAfterChild1) { /* drain */ }
      const rParentAfterChild1 = await sParentAfterChild1.result();
      assert.equal(rParentAfterChild1.stopReason, "stop");
      assert.equal(rParentAfterChild1.provider, "openai");
      assert.deepEqual(upstreamCalls.slice(callsBeforeParent), ["openai/gpt-5.2-codex"]);
      assert.ok(
        parent.statusHistory.at(-1)?.includes("◈ pokemon/pichu → openai/gpt-5.2-codex"),
        `Expected parent status bar to show pokemon/pichu, got: ${parent.statusHistory.at(-1)}`,
      );

      // 6. Child #2 starts AND emits session_shutdown when closing:
      //    MUST NOT unregister "pokemon" from the shared ModelRuntime while parent is alive
      registerPiModelGroupsExtension(child2.pi, {
        configPath,
        enableWatcher: false,
        createEventStream: createLocalEventStream,
        streamSimple: mockStreamSimple,
      });
      child2.setModel(raichuModel);
      child2.emit("session_start");
      child2.emit("session_shutdown");
      child2.invalidate();

      assert.equal(sharedProviders.has("pokemon"), true);
      const sParentAfterChild2 = sharedProviders.get("pokemon")!.streamSimple!(pichuModel, {
        messages: [],
      }, { sessionId: "parent-session" });
      for await (const _ of sParentAfterChild2) { /* drain */ }
      assert.equal((await sParentAfterChild2.result()).stopReason, "stop");

      // 7. When parent finally shuts down, no live bindings remain -> provider is cleanly unregistered
      parent.emit("session_shutdown");
      assert.equal(sharedProviders.has("pokemon"), false);
    } finally {
      parentCtrl.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces an idle RuntimeHub on /reload so freshly loaded module code takes effect", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-groups-reload-"));
    const configPath = path.join(dir, "model-groups.json");

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        provider: "pokemon",
        groups: {
          pikachu: {
            name: "Pikachu",
            models: ["anthropic/claude-sonnet-4-5"],
          },
        },
      }),
      "utf-8",
    );

    const anthropic = makeModel("anthropic", "claude-sonnet-4-5", "anthropic-messages");
    const sharedModelRuntime = { id: "reload-runtime" };
    const sharedProviders = new Map<string, ProviderConfigLike>();

    const makeHost = () => {
      const handlers = new Map<string, Array<(event: any, ctx: ExtensionContextLike) => unknown>>();
      const pi: ExtensionAPILike = {
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
        registerProvider(name, cfg) {
          sharedProviders.set(name, cfg);
        },
        unregisterProvider(name) {
          sharedProviders.delete(name);
        },
      };
      const ctx: ExtensionContextLike = {
        hasUI: true,
        modelRegistry: {
          runtime: sharedModelRuntime,
          find: (p, id) => (p === anthropic.provider && id === anthropic.id ? anthropic : undefined),
          getAll: () => [anthropic],
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
        } as ModelRegistryLike & { runtime: object },
        ui: { notify: () => {}, setStatus: () => {} },
      };
      return {
        pi,
        emit: (name: string) => {
          for (const fn of handlers.get(name) ?? []) fn({}, ctx);
        },
      };
    };

    const calls: string[] = [];
    const beforeReload = makeHost();
    const ctrl1 = registerPiModelGroupsExtension(beforeReload.pi, {
      configPath,
      enableWatcher: false,
      createEventStream: createLocalEventStream,
      streamSimple: (model) => {
        calls.push("old");
        const s = createLocalEventStream();
        queueMicrotask(() => {
          const done = makeMessage(model, "old", "stop");
          s.push({ type: "done", reason: "stop", message: done });
          s.end(done);
        });
        return s;
      },
    });

    const afterReload = makeHost();
    let ctrl2: ReturnType<typeof registerPiModelGroupsExtension> | undefined;
    try {
      beforeReload.emit("session_start");
      // Simulate /reload: old extension shuts down on the same ModelRuntime
      beforeReload.emit("session_shutdown");

      ctrl2 = registerPiModelGroupsExtension(afterReload.pi, {
        configPath,
        enableWatcher: false,
        createEventStream: createLocalEventStream,
        streamSimple: (model) => {
          calls.push("new");
          const s = createLocalEventStream();
          queueMicrotask(() => {
            const done = makeMessage(model, "new", "stop");
            s.push({ type: "done", reason: "stop", message: done });
            s.end(done);
          });
          return s;
        },
      });
      afterReload.emit("session_start");

      const registered = sharedProviders.get("pokemon");
      assert.ok(registered);
      assert.deepEqual(registered.models?.[0]?.thinkingLevelMap, {
        minimal: null,
        xhigh: null,
        max: "max",
      });

      const virtualModel: ModelLike = {
        ...registered.models![0]!,
        provider: "pokemon",
        api: registered.api!,
      };
      const stream = registered.streamSimple!(virtualModel, { messages: [] });
      for await (const _ of stream) { /* drain */ }
      assert.equal((await stream.result()).stopReason, "stop");
      assert.deepEqual(calls, ["new"]);
    } finally {
      ctrl1.dispose();
      ctrl2?.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
