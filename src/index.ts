import { buildProviderModels, resolveGroupCandidates } from "./capabilities.js";
import { ModelCircuitBreaker } from "./circuit-breaker.js";
import {
  ConfigWatcher,
  VIRTUAL_PROVIDER_API,
  VIRTUAL_PROVIDER_API_KEY,
  VIRTUAL_PROVIDER_BASE_URL,
  getDefaultConfigPath,
  loadConfigSync,
  resolveGroupThinkingLevel,
} from "./config.js";
import { loadPiAiRuntime } from "./event-stream.js";
import { createGroupStreamRouter } from "./router.js";
import {
  notifyError,
  notifyInfo,
  notifyWarn,
  updateStatusBar,
} from "./status.js";
import type {
  ConfigLoadResult,
  CreateEventStreamFn,
  ExtensionAPILike,
  ExtensionContextLike,
  ModelGroupsConfig,
  ModelLike,
  ModelRegistryLike,
  ProviderConfigLike,
  StreamSimpleFn,
} from "./types.js";

export interface PiModelGroupsDeps {
  configPath?: string;
  now?: () => number;
  streamSimple?: StreamSimpleFn;
  createEventStream?: CreateEventStreamFn;
  circuitBreaker?: ModelCircuitBreaker;
  enableWatcher?: boolean;
}

export interface PiModelGroupsController {
  getConfig: () => ModelGroupsConfig;
  getCircuitBreaker: () => ModelCircuitBreaker;
  reloadNow: () => ConfigLoadResult;
  dispose: () => void;
}

interface SessionBinding {
  readonly pi: ExtensionAPILike;
  isDisposed: () => boolean;
  isAlive: () => boolean;
  getRegistry: () => ModelRegistryLike | undefined;
  hasLiveUI: () => boolean;
  getActiveModel: () => ModelLike | undefined;
  getSessionId: () => string | undefined;
  getThinkingLevel: () => string | undefined;
  runWithUI: (fn: (ctx: ExtensionContextLike) => void) => boolean;
  registerProvider: (
    providerName: string,
    previousProviderName: string | undefined,
    registration: ProviderConfigLike,
    ignoreStale: boolean,
  ) => boolean;
  unregisterProvider: (providerName: string) => void;
  markDetached: () => void;
}

interface RuntimeHub {
  configPath: string;
  readonly circuitBreaker: ModelCircuitBreaker;
  readonly lastRoutedByGroup: Map<string, string>;
  readonly lastRoutedBySession: Map<string, string>;
  readonly bindings: Set<SessionBinding>;
  routeCore: StreamSimpleFn;
  currentLoad: ConfigLoadResult;
  currentConfig: ModelGroupsConfig;
  registeredProviderName: string;
  providerRegistered: boolean;
  watcher: ConfigWatcher | null;
  expiryRefreshTimer: NodeJS.Timeout | null;
  enableWatcher: boolean;
  streamRouter: StreamSimpleFn;

  markShared: (runtimeKey: object) => void;
  pruneDeadBindings: () => void;
  hasLiveBindings: () => boolean;
  getLiveBinding: (preferUI?: boolean) => SessionBinding | undefined;
  getLiveRegistry: () => ModelRegistryLike | undefined;
  attachBinding: (
    binding: SessionBinding,
  ) => { isFirstLiveBinding: boolean; tookOverUI: boolean };
  detachBinding: (binding: SessionBinding, unregisterIfLast: boolean) => void;
  ensureWatcher: () => void;
  closeWatcher: () => void;
  clearExpiryRefreshTimer: () => void;
  refreshStatus: () => void;
  notifyInfo: (message: string) => void;
  notifyWarn: (message: string) => void;
  notifyError: (message: string) => void;
  buildProviderRegistration: (config: ModelGroupsConfig) => ProviderConfigLike;
  registerProviderOnLiveBinding: (
    preferred?: SessionBinding,
    ignoreStale?: boolean,
  ) => boolean;
  handleConfigReload: (result: ConfigLoadResult) => void;
}

interface GlobalRuntimeHubStore {
  byRuntime: WeakMap<object, RuntimeHub>;
}

const GLOBAL_HUB_STORE_KEY = Symbol.for("pi-model-groups.runtimeHubStore.v2");

function getGlobalRuntimeHubStore(): GlobalRuntimeHubStore {
  const g = globalThis as typeof globalThis & {
    [GLOBAL_HUB_STORE_KEY]?: GlobalRuntimeHubStore;
  };
  if (!g[GLOBAL_HUB_STORE_KEY]) {
    g[GLOBAL_HUB_STORE_KEY] = {
      byRuntime: new WeakMap<object, RuntimeHub>(),
    };
  }
  return g[GLOBAL_HUB_STORE_KEY]!;
}

function getModelRuntimeKey(
  registry: ModelRegistryLike | undefined,
): object | undefined {
  if (!registry || typeof registry !== "object") return undefined;
  const runtime = (registry as { runtime?: unknown }).runtime;
  return runtime && typeof runtime === "object" ? (runtime as object) : undefined;
}

function truncateReason(reason: string, maxLen = 64): string {
  const oneLine = reason.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 3)}...`;
}

function isStaleExtensionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("extension ctx is stale") ||
    msg.includes("api is no longer active") ||
    msg.includes("session replacement or reload")
  );
}

function createRuntimeHub(options: {
  configPath: string;
  initialLoad: ConfigLoadResult;
  circuitBreaker: ModelCircuitBreaker;
  enableWatcher: boolean;
  streamSimple?: StreamSimpleFn;
  createEventStream?: CreateEventStreamFn;
  resolveHub: () => RuntimeHub;
}): RuntimeHub {
  const store = getGlobalRuntimeHubStore();
  const forgetBindingSession = (binding: SessionBinding) => {
    const sessionId = binding.getSessionId();
    if (!sessionId) return;
    for (const key of [...hub.lastRoutedBySession.keys()]) {
      if (key.startsWith(`${sessionId}\u0000`)) hub.lastRoutedBySession.delete(key);
    }
  };

  const hub: RuntimeHub = {
    configPath: options.configPath,
    circuitBreaker: options.circuitBreaker,
    lastRoutedByGroup: new Map<string, string>(),
    lastRoutedBySession: new Map<string, string>(),
    bindings: new Set<SessionBinding>(),
    routeCore: undefined as unknown as StreamSimpleFn,
    currentLoad: options.initialLoad,
    currentConfig: options.initialLoad.config,
    registeredProviderName: options.initialLoad.config.provider,
    providerRegistered: false,
    watcher: null,
    expiryRefreshTimer: null,
    enableWatcher: options.enableWatcher,
    streamRouter: undefined as unknown as StreamSimpleFn,

    markShared(runtimeKey: object) {
      store.byRuntime.set(runtimeKey, hub);
    },

    pruneDeadBindings() {
      for (const binding of [...hub.bindings]) {
        if (!binding.isAlive()) {
          forgetBindingSession(binding);
          hub.bindings.delete(binding);
          binding.markDetached();
        }
      }
      if (hub.bindings.size === 0) {
        hub.clearExpiryRefreshTimer();
        hub.closeWatcher();
      }
    },

    hasLiveBindings() {
      hub.pruneDeadBindings();
      return hub.bindings.size > 0;
    },

    getLiveBinding(preferUI = false) {
      hub.pruneDeadBindings();
      if (preferUI) {
        for (const binding of hub.bindings) {
          if (binding.hasLiveUI()) {
            return binding;
          }
        }
      }
      for (const binding of hub.bindings) {
        return binding;
      }
      return undefined;
    },

    getLiveRegistry() {
      hub.pruneDeadBindings();
      // Prefer a UI-bearing (parent) live binding first, then any live binding
      for (const binding of hub.bindings) {
        if (binding.hasLiveUI()) {
          const registry = binding.getRegistry();
          if (registry) return registry;
        }
      }
      for (const binding of hub.bindings) {
        const registry = binding.getRegistry();
        if (registry) return registry;
      }
      return undefined;
    },

    attachBinding(binding: SessionBinding) {
      hub.pruneDeadBindings();
      const hadLiveBindings = hub.bindings.size > 0;
      let hadLiveUI = false;
      for (const existing of hub.bindings) {
        if (existing !== binding && existing.hasLiveUI()) {
          hadLiveUI = true;
          break;
        }
      }
      hub.bindings.add(binding);
      return {
        isFirstLiveBinding: !hadLiveBindings,
        tookOverUI: !hadLiveUI && binding.hasLiveUI(),
      };
    },

    detachBinding(binding: SessionBinding, unregisterIfLast: boolean) {
      hub.bindings.delete(binding);
      forgetBindingSession(binding);
      hub.pruneDeadBindings();
      if (hub.bindings.size === 0) {
        hub.clearExpiryRefreshTimer();
        hub.closeWatcher();
        if (unregisterIfLast && hub.providerRegistered && hub.registeredProviderName) {
          const nameToUnregister = hub.registeredProviderName;
          hub.providerRegistered = false;
          binding.unregisterProvider(nameToUnregister);
        }
      } else {
        // Other live sessions (e.g. parent or running background subagents) still share this ModelRuntime
        hub.refreshStatus();
      }
    },

    clearExpiryRefreshTimer() {
      if (hub.expiryRefreshTimer) {
        clearTimeout(hub.expiryRefreshTimer);
        hub.expiryRefreshTimer = null;
      }
    },

    closeWatcher() {
      if (hub.watcher) {
        hub.watcher.close();
        hub.watcher = null;
      }
    },

    ensureWatcher() {
      if (!hub.enableWatcher || hub.watcher || !hub.hasLiveBindings()) {
        return;
      }
      hub.watcher = new ConfigWatcher(
        hub.configPath,
        hub.currentConfig.watchDebounceMs,
        (result) => hub.handleConfigReload(result),
      );
      hub.watcher.start();
    },

    refreshStatus() {
      hub.clearExpiryRefreshTimer();
      const uiBinding = hub.getLiveBinding(true);
      if (!uiBinding || !uiBinding.hasLiveUI()) {
        return;
      }

      const openCount = hub.circuitBreaker.getOpenCount();
      const active = uiBinding.runWithUI((ctx) => {
        updateStatusBar(ctx, {
          config: hub.currentConfig,
          activeModel: uiBinding.getActiveModel(),
          lastRoutedByGroup: uiBinding.getSessionId()
            ? new Map(Object.keys(hub.currentConfig.groups).flatMap((groupId) => {
                const candidate = hub.lastRoutedBySession.get(`${uiBinding.getSessionId()}\u0000${groupId}`);
                return candidate ? [[groupId, candidate] as [string, string]] : [];
              }))
            : hub.lastRoutedByGroup,
          openCircuitCount: openCount,
        });
      });

      if (!active || !hub.currentConfig.showStatusBar) {
        return;
      }
      const nextExpiryMs = hub.circuitBreaker.getNextExpiryMs();
      if (nextExpiryMs !== null && nextExpiryMs >= 0) {
        hub.expiryRefreshTimer = setTimeout(() => {
          hub.expiryRefreshTimer = null;
          hub.refreshStatus();
        }, nextExpiryMs + 25);
        hub.expiryRefreshTimer.unref?.();
      }
    },

    notifyInfo(message: string) {
      const uiBinding = hub.getLiveBinding(true);
      if (!uiBinding || !uiBinding.hasLiveUI()) return;
      uiBinding.runWithUI((ctx) => notifyInfo(ctx, message));
    },

    notifyWarn(message: string) {
      const uiBinding = hub.getLiveBinding(true);
      if (!uiBinding || !uiBinding.hasLiveUI()) return;
      uiBinding.runWithUI((ctx) => notifyWarn(ctx, message));
    },

    notifyError(message: string) {
      const uiBinding = hub.getLiveBinding(true);
      if (!uiBinding || !uiBinding.hasLiveUI()) return;
      uiBinding.runWithUI((ctx) => notifyError(ctx, message));
    },

    buildProviderRegistration(config: ModelGroupsConfig): ProviderConfigLike {
      return {
        baseUrl: VIRTUAL_PROVIDER_BASE_URL,
        apiKey: VIRTUAL_PROVIDER_API_KEY,
        api: VIRTUAL_PROVIDER_API,
        models: buildProviderModels(config, hub.getLiveRegistry()),
        streamSimple: hub.streamRouter,
      };
    },

    registerProviderOnLiveBinding(
      preferred?: SessionBinding,
      ignoreStale = true,
    ): boolean {
      hub.pruneDeadBindings();
      const ordered: SessionBinding[] = [];
      const seen = new Set<SessionBinding>();
      const pushUnique = (b: SessionBinding | undefined) => {
        if (b && !seen.has(b)) {
          seen.add(b);
          ordered.push(b);
        }
      };

      if (preferred && preferred.isAlive()) {
        pushUnique(preferred);
      }
      for (const b of hub.bindings) {
        if (b.hasLiveUI()) pushUnique(b);
      }
      for (const b of hub.bindings) {
        pushUnique(b);
      }

      const nextProvider = hub.currentConfig.provider;
      const registration = hub.buildProviderRegistration(hub.currentConfig);
      let registered = false;

      for (const candidate of ordered) {
        const previousProvider =
          hub.providerRegistered && hub.registeredProviderName !== nextProvider
            ? hub.registeredProviderName
            : undefined;
        const ok = candidate.registerProvider(
          nextProvider,
          previousProvider,
          registration,
          ignoreStale,
        );
        if (ok) {
          hub.registeredProviderName = nextProvider;
          hub.providerRegistered = true;
          registered = true;
          continue;
        }
        // Candidate's pi was stale; prune it and try the next live binding
        forgetBindingSession(candidate);
        hub.bindings.delete(candidate);
        candidate.markDetached();
      }

      if (hub.bindings.size === 0) {
        hub.clearExpiryRefreshTimer();
        hub.closeWatcher();
      }
      return registered;
    },

    handleConfigReload(result: ConfigLoadResult) {
      hub.pruneDeadBindings();
      if (hub.bindings.size === 0) {
        return;
      }
      if (result.source === "default" && hub.currentLoad.source !== "default") {
        hub.notifyWarn(`config reload rejected (${result.reason}); keeping the last valid configuration`);
        return;
      }

      hub.currentLoad = result;
      hub.currentConfig = result.config;

      for (const key of [...hub.lastRoutedBySession.keys()]) {
        const separator = key.indexOf("\u0000");
        const groupId = separator >= 0 ? key.slice(separator + 1) : "";
        if (!hub.currentConfig.groups[groupId]) {
          hub.lastRoutedBySession.delete(key);
          continue;
        }
        const preferred = hub.lastRoutedBySession.get(key);
        const { candidates } = resolveGroupCandidates(
          hub.currentConfig.groups[groupId]!,
          hub.currentConfig,
          hub.getLiveRegistry(),
        );
        if (!candidates.some((candidate) => candidate.modelKey === preferred)) {
          hub.lastRoutedBySession.delete(key);
        }
      }

      // Drop stale last-routed entries for removed groups
      for (const groupId of [...hub.lastRoutedByGroup.keys()]) {
        if (!hub.currentConfig.groups[groupId]) {
          hub.lastRoutedByGroup.delete(groupId);
        }
      }

      if (!hub.registerProviderOnLiveBinding(undefined, true)) {
        return;
      }
      hub.refreshStatus();

      const groupIds = Object.keys(hub.currentConfig.groups);
      if (result.source === "default") {
        hub.notifyWarn(
          `config fallback (${result.reason}): using defaults (${hub.currentConfig.provider}: ${groupIds.join(", ")})`,
        );
      } else if (result.warnings.length > 0) {
        hub.notifyWarn(
          `reloaded ${hub.currentConfig.provider} (${result.warnings.length} warning${result.warnings.length > 1 ? "s" : ""}): ${truncateReason(result.warnings[0] ?? "")}`,
        );
      } else {
        hub.notifyInfo(
          `reloaded ${hub.currentConfig.provider} (${groupIds.length} groups: ${groupIds.join(", ")})`,
        );
      }
    },
  };

  const routeCore = createGroupStreamRouter({
    getConfig: () => hub.currentConfig,
    getRegistry: (provider) => provider === hub.currentConfig.provider ? hub.getLiveRegistry() : undefined,
    circuitBreaker: hub.circuitBreaker,
    getCircuitBreaker: () => hub.circuitBreaker,
    getPreferredCandidate: (sessionId, groupId) =>
      hub.lastRoutedBySession.get(`${sessionId}\u0000${groupId}`),
    getThinkingLevel: (sessionId) => {
      const binding = sessionId
        ? [...hub.bindings].find((candidate) => candidate.getSessionId() === sessionId)
        : undefined;
      return binding?.getThinkingLevel();
    },
    streamSimple: options.streamSimple,
    createEventStream: options.createEventStream,
    onRouteActive: () => hub.refreshStatus(),
    onRouteSuccess: (info) => {
      let binding = info.sessionId
        ? [...hub.bindings].find((candidate) => candidate.getSessionId() === info.sessionId)
        : undefined;
      if (info.sessionId && binding?.isAlive()) {
        hub.lastRoutedBySession.set(`${info.sessionId}\u0000${info.groupId}`, info.modelKey);
      } else if (!info.sessionId && hub.bindings.size === 1) {
        binding = [...hub.bindings][0];
      }
      if (binding?.hasLiveUI()) hub.lastRoutedByGroup.set(info.groupId, info.modelKey);
      hub.refreshStatus();
    },
    onFallback: (info) => {
      const binding = info.sessionId
        ? [...hub.bindings].find((candidate) => candidate.getSessionId() === info.sessionId)
        : hub.bindings.size === 1 ? [...hub.bindings][0] : undefined;
      if (binding?.hasLiveUI()) binding.runWithUI((ctx) => notifyInfo(ctx,
        `${info.groupId}: ${info.fromModelKey} (${truncateReason(info.reason)}) → ${info.toModelKey}`,
      ));
    },
    onCircuitTrip: (info) => {
      const secs = Math.max(1, Math.round(info.cooldownMs / 1000));
      hub.notifyWarn(
        `circuit open: ${info.modelKey} (${info.consecutiveFailures}x fail, cooldown ${secs}s)`,
      );
      hub.refreshStatus();
    },
    onAllFailed: (groupId, diagnostics, sessionId) => {
      const cooldownCount = diagnostics.filter((d) => d.status === "cooldown").length;
      const failedCount = diagnostics.filter((d) => d.status === "failed").length;
      const missingCount = diagnostics.filter(
        (d) => d.status === "not_found" || d.status === "no_auth",
      ).length;
      const parts: string[] = [];
      if (cooldownCount > 0) parts.push(`${cooldownCount} cooldown`);
      if (failedCount > 0) parts.push(`${failedCount} failed`);
      if (missingCount > 0) parts.push(`${missingCount} unconfigured`);
      const binding = sessionId
        ? [...hub.bindings].find((candidate) => candidate.getSessionId() === sessionId)
        : hub.bindings.size === 1 ? [...hub.bindings][0] : undefined;
      if (binding?.hasLiveUI()) binding.runWithUI((ctx) => notifyError(ctx,
        `${hub.currentConfig.provider}/${groupId} unavailable (${parts.join(", ") || "empty"})`,
      ));
      hub.refreshStatus();
    },
  });
  hub.routeCore = routeCore;
  hub.streamRouter = (model, context, streamOptions) => {
    // Only this extension's bound runtime may dispatch this provider entry.
    const owner = options.resolveHub();
    owner.pruneDeadBindings();
    const sessionId = streamOptions?.sessionId ?? (owner.bindings.size === 1
      ? [...owner.bindings][0]?.getSessionId()
      : undefined);
    return owner.routeCore(model, context, sessionId ? { ...streamOptions, sessionId } : streamOptions);
  };


  return hub;
}

/**
 * Creates a configurable pi-model-groups extension instance (useful for both Pi runtime and tests).
 */
export function registerPiModelGroupsExtension(
  pi: ExtensionAPILike,
  deps: PiModelGroupsDeps = {},
): PiModelGroupsController {
  // Eagerly warm @earendil-works/pi-ai in the background if not injected
  if (!deps.streamSimple || !deps.createEventStream) {
    void loadPiAiRuntime();
  }

  const configPath = deps.configPath ?? getDefaultConfigPath();
  const initialLoad = loadConfigSync(configPath);
  let pendingStartupWarnings: string[] = [...initialLoad.warnings];

  let latestCtx: ExtensionContextLike | undefined;
  let activeModelOverride: ModelLike | undefined;
  let bindingSessionId: string | undefined;
  let isDisposed = false;

  const localHub = createRuntimeHub({
    configPath,
    initialLoad,
    circuitBreaker: deps.circuitBreaker ?? new ModelCircuitBreaker(deps.now),
    enableWatcher: deps.enableWatcher !== false,
    streamSimple: deps.streamSimple,
    createEventStream: deps.createEventStream,
    resolveHub: () => activeHub,
  });

  let activeHub: RuntimeHub = localHub;

  const clearCapturedContext = () => {
    latestCtx = undefined;
  };

  const readFromCtx = <T>(
    reader: (ctx: ExtensionContextLike) => T,
  ): T | undefined => {
    if (isDisposed || !latestCtx) return undefined;
    try {
      return reader(latestCtx);
    } catch {
      // Captured ExtensionContext was invalidated after session replacement or reload
      clearCapturedContext();
      return undefined;
    }
  };

  const isCtxAlive = (): boolean => {
    if (isDisposed || !latestCtx) return false;
    try {
      // ExtensionRunner.assertActive() guards every getter on ctx
      void latestCtx.hasUI;
      return true;
    } catch {
      clearCapturedContext();
      return false;
    }
  };

  const binding: SessionBinding = {
    pi,
    isDisposed: () => isDisposed,
    isAlive: isCtxAlive,
    getRegistry: () => readFromCtx((ctx) => ctx.modelRegistry),
    getSessionId: () => bindingSessionId,
    getThinkingLevel: () => readFromCtx((ctx) => pi.getThinkingLevel?.() ?? ctx.thinkingLevel),
    hasLiveUI: () =>
      Boolean(
        readFromCtx((ctx) => ctx.hasUI !== false && Boolean(ctx.ui)),
      ),
    getActiveModel: () => activeModelOverride ?? readFromCtx((ctx) => ctx.model),
    runWithUI: (fn) => {
      if (!isCtxAlive() || !latestCtx) return false;
      try {
        fn(latestCtx);
        return true;
      } catch {
        clearCapturedContext();
        return false;
      }
    },
    registerProvider: (
      providerName,
      previousProviderName,
      registration,
      ignoreStale,
    ) => {
      if (isDisposed) return false;
      try {
        if (
          previousProviderName &&
          previousProviderName !== providerName &&
          typeof pi.unregisterProvider === "function"
        ) {
          pi.unregisterProvider(previousProviderName);
        }
        pi.registerProvider(providerName, registration);
        activeModelOverride = readFromCtx((ctx) => ctx.model);
        return true;
      } catch (err) {
        if (ignoreStale && isStaleExtensionError(err)) {
          isDisposed = true;
          clearCapturedContext();
          return false;
        }
        throw err;
      }
    },
    unregisterProvider: (providerName) => {
      if (typeof pi.unregisterProvider !== "function") return;
      try {
        pi.unregisterProvider(providerName);
      } catch {
        // Extension API may already be invalidated after session replacement or reload
      }
    },
    markDetached: () => {
      isDisposed = true;
      clearCapturedContext();
      activeModelOverride = undefined;
    },
  };

  const applyThinkingLevelForModel = (
    model: ModelLike | undefined,
    onlyIfUnset = false,
  ) => {
    if (isDisposed || !model || model.provider !== activeHub.currentConfig.provider) {
      return;
    }
    if (onlyIfUnset && binding.getThinkingLevel() !== undefined) return;
    const group = activeHub.currentConfig.groups[model.id];
    if (!group) return;
    const thinkingLevel = resolveGroupThinkingLevel(activeHub.currentConfig, group);
    if (thinkingLevel && typeof pi.setThinkingLevel === "function") {
      try {
        pi.setThinkingLevel(thinkingLevel);
      } catch (err) {
        if (isStaleExtensionError(err)) {
          dispose();
          return;
        }
        throw err;
      }
    }
  };

  const dispose = () => {
    if (isDisposed) return;
    const sessionId = bindingSessionId;
    if (sessionId) {
      for (const key of [...activeHub.lastRoutedBySession.keys()]) {
        if (key.startsWith(`${sessionId}\u0000`)) activeHub.lastRoutedBySession.delete(key);
      }
    }
    bindingSessionId = undefined;
    isDisposed = true;
    clearCapturedContext();
    activeModelOverride = undefined;
    activeHub.detachBinding(binding, true);
  };

  // Synchronous startup registration (no custom slash commands registered)
  const initialRegistered = binding.registerProvider(
    localHub.currentConfig.provider,
    undefined,
    localHub.buildProviderRegistration(localHub.currentConfig),
    false,
  );
  if (initialRegistered) {
    localHub.registeredProviderName = localHub.currentConfig.provider;
    localHub.providerRegistered = true;
  }

  // Lifecycle hooks
  pi.on("session_start", (_event, ctx) => {
    isDisposed = false;
    latestCtx = ctx;
    activeModelOverride = readFromCtx((c) => c.model);
    const previousSessionId = bindingSessionId;
    bindingSessionId = readFromCtx((c) => c.sessionManager?.getSessionId());
    if (previousSessionId && previousSessionId !== bindingSessionId) {
      for (const key of [...activeHub.lastRoutedBySession.keys()]) {
        if (key.startsWith(`${previousSessionId}\u0000`)) activeHub.lastRoutedBySession.delete(key);
      }
    }

    // Join or create a shared RuntimeHub keyed by the underlying ModelRuntime so
    // in-process subagents (e.g. pi-tachikoma) sharing a ModelRuntime do not clobber
    // the parent's provider registration, circuit breaker, or UI context when they exit.
    const registry = binding.getRegistry();
    const runtimeKey = getModelRuntimeKey(registry);
    if (runtimeKey) {
      const store = getGlobalRuntimeHubStore();
      const existing = store.byRuntime.get(runtimeKey);
      if (existing && existing !== activeHub) {
        activeHub = existing;
      } else if (!existing) {
        activeHub.markShared(runtimeKey);
      }
    }

    const { isFirstLiveBinding, tookOverUI } = activeHub.attachBinding(binding);

    // Refresh config & router when taking over as primary session (startup or /reload)
    if (isFirstLiveBinding || tookOverUI) {
      if (activeHub !== localHub) {
        activeHub.configPath = configPath;
        activeHub.enableWatcher = deps.enableWatcher !== false;
        activeHub.closeWatcher();
        activeHub.currentLoad = initialLoad;
        activeHub.currentConfig = initialLoad.config;
      }
    }

    // Re-register with real modelRegistry so conservative capability aggregation is accurate.
    // When a child session joins an already-live parent hub, prefer re-registering via the
    // live UI owner so the shared ModelRuntime stays bound to the parent's active hub.
    const preferredRegistrar =
      isFirstLiveBinding || tookOverUI ? binding : undefined;
    if (!activeHub.registerProviderOnLiveBinding(preferredRegistrar, true)) {
      return;
    }

    applyThinkingLevelForModel(activeModelOverride, true);

    if (isFirstLiveBinding || tookOverUI) {
      activeHub.refreshStatus();

      if (pendingStartupWarnings.length > 0) {
        const warning = pendingStartupWarnings[0]!;
        activeHub.notifyWarn(warning);
        pendingStartupWarnings = [];
      }

      activeHub.ensureWatcher();
    }
  });

  pi.on("model_select", (event, ctx) => {
    if (isDisposed) return;
    latestCtx = ctx;
    const selected: ModelLike | undefined =
      event?.model ?? readFromCtx((c) => c.model);
    activeModelOverride = selected;
    applyThinkingLevelForModel(selected);
    activeHub.refreshStatus();
  });

  pi.on("turn_start", (_event, ctx) => {
    if (isDisposed) return;
    latestCtx = ctx;
    const currentModel = readFromCtx((c) => c.model);
    if (currentModel) {
      activeModelOverride = currentModel;
    }
    activeHub.refreshStatus();
  });

  pi.on("before_agent_start", (_event, ctx) => {
    if (isDisposed) return;
    latestCtx = ctx;
    const currentModel = readFromCtx((c) => c.model);
    if (currentModel) {
      activeModelOverride = currentModel;
    }
    activeHub.refreshStatus();
  });

  pi.on("session_shutdown", () => {
    dispose();
  });

  return {
    getConfig: () => activeHub.currentConfig,
    getCircuitBreaker: () => activeHub.circuitBreaker,
    reloadNow: () => {
      const result = loadConfigSync(activeHub.configPath);
      activeHub.handleConfigReload(result);
      return result;
    },
    dispose,
  };
}

export default function piModelGroupsExtension(pi: ExtensionAPILike): void {
  registerPiModelGroupsExtension(pi);
}

// Re-export core modules for programmatic usage & testing
export * from "./types.js";
export * from "./config.js";
export * from "./capabilities.js";
export * from "./circuit-breaker.js";
export * from "./error-classifier.js";
export * from "./router.js";
export * from "./status.js";
export * from "./event-stream.js";
