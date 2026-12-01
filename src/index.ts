import { buildProviderModels } from "./capabilities.js";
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
  const circuitBreaker = deps.circuitBreaker ?? new ModelCircuitBreaker(deps.now);
  const lastRoutedByGroup = new Map<string, string>();

  let currentLoad = loadConfigSync(configPath);
  let currentConfig: ModelGroupsConfig = currentLoad.config;
  let registeredProviderName = currentConfig.provider;
  let pendingStartupWarnings: string[] = [...currentLoad.warnings];

  let latestCtx: ExtensionContextLike | undefined;
  let activeModelOverride: ModelLike | undefined;
  let watcher: ConfigWatcher | null = null;
  let expiryRefreshTimer: NodeJS.Timeout | null = null;
  let isDisposed = false;
  let providerRegistered = false;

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

  const runWithActiveCtx = (fn: (ctx: ExtensionContextLike) => void): boolean => {
    if (isDisposed || !latestCtx) return false;
    try {
      // Probe ctx liveness (ExtensionRunner.assertActive() guards every getter)
      void latestCtx.hasUI;
      fn(latestCtx);
      return true;
    } catch {
      clearCapturedContext();
      return false;
    }
  };

  const getModelRegistry = (): ModelRegistryLike | undefined =>
    readFromCtx((ctx) => ctx.modelRegistry);

  const getActiveModel = (): ModelLike | undefined =>
    activeModelOverride ?? readFromCtx((ctx) => ctx.model);

  const clearExpiryRefreshTimer = () => {
    if (expiryRefreshTimer) {
      clearTimeout(expiryRefreshTimer);
      expiryRefreshTimer = null;
    }
  };

  const refreshStatus = () => {
    clearExpiryRefreshTimer();
    if (isDisposed) {
      return;
    }

    const openCount = circuitBreaker.getOpenCount();
    const active = runWithActiveCtx((ctx) => {
      updateStatusBar(ctx, {
        config: currentConfig,
        activeModel: getActiveModel(),
        lastRoutedByGroup,
        openCircuitCount: openCount,
      });
    });

    // Schedule passive UI refresh when the nearest circuit cooldown expires (no probe sent)
    if (!active || !currentConfig.showStatusBar || isDisposed) {
      return;
    }
    const nextExpiryMs = circuitBreaker.getNextExpiryMs();
    if (nextExpiryMs !== null && nextExpiryMs >= 0) {
      expiryRefreshTimer = setTimeout(() => {
        expiryRefreshTimer = null;
        refreshStatus();
      }, nextExpiryMs + 25);
      expiryRefreshTimer.unref?.();
    }
  };

  const streamRouter = createGroupStreamRouter({
    getConfig: () => currentConfig,
    getRegistry: getModelRegistry,
    circuitBreaker,
    streamSimple: deps.streamSimple,
    createEventStream: deps.createEventStream,
    onRouteActive: (info) => {
      if (isDisposed) return;
      lastRoutedByGroup.set(info.groupId, info.modelKey);
      refreshStatus();
    },
    onFallback: (info) => {
      runWithActiveCtx((ctx) => {
        notifyInfo(
          ctx,
          `${info.groupId}: ${info.fromModelKey} (${truncateReason(info.reason)}) → ${info.toModelKey}`,
        );
      });
    },
    onCircuitTrip: (info) => {
      const secs = Math.max(1, Math.round(info.cooldownMs / 1000));
      runWithActiveCtx((ctx) => {
        notifyWarn(
          ctx,
          `circuit open: ${info.modelKey} (${info.consecutiveFailures}x fail, cooldown ${secs}s)`,
        );
      });
      refreshStatus();
    },
    onAllFailed: (groupId, diagnostics) => {
      const cooldownCount = diagnostics.filter((d) => d.status === "cooldown").length;
      const failedCount = diagnostics.filter((d) => d.status === "failed").length;
      const missingCount = diagnostics.filter(
        (d) => d.status === "not_found" || d.status === "no_auth",
      ).length;
      const parts: string[] = [];
      if (cooldownCount > 0) parts.push(`${cooldownCount} cooldown`);
      if (failedCount > 0) parts.push(`${failedCount} failed`);
      if (missingCount > 0) parts.push(`${missingCount} unconfigured`);
      runWithActiveCtx((ctx) => {
        notifyError(
          ctx,
          `${currentConfig.provider}/${groupId} unavailable (${parts.join(", ") || "empty"})`,
        );
      });
      refreshStatus();
    },
  });

  const buildProviderRegistration = (
    config: ModelGroupsConfig,
  ): ProviderConfigLike => ({
    baseUrl: VIRTUAL_PROVIDER_BASE_URL,
    apiKey: VIRTUAL_PROVIDER_API_KEY,
    api: VIRTUAL_PROVIDER_API,
    models: buildProviderModels(config, getModelRegistry()),
    streamSimple: streamRouter,
  });

  const dispose = () => {
    if (isDisposed) return;
    isDisposed = true;
    clearExpiryRefreshTimer();
    if (watcher) {
      watcher.close();
      watcher = null;
    }
    clearCapturedContext();
    activeModelOverride = undefined;
    if (
      providerRegistered &&
      registeredProviderName &&
      typeof pi.unregisterProvider === "function"
    ) {
      const nameToUnregister = registeredProviderName;
      providerRegistered = false;
      try {
        pi.unregisterProvider(nameToUnregister);
      } catch {
        // Extension API may already be invalidated after session replacement or reload
      }
    }
  };

  const registerCurrentProvider = (ignoreStale = false): boolean => {
    if (isDisposed) return false;
    const nextProvider = currentConfig.provider;
    try {
      if (
        providerRegistered &&
        registeredProviderName &&
        registeredProviderName !== nextProvider &&
        typeof pi.unregisterProvider === "function"
      ) {
        pi.unregisterProvider(registeredProviderName);
      }
      pi.registerProvider(nextProvider, buildProviderRegistration(currentConfig));
      registeredProviderName = nextProvider;
      providerRegistered = true;
      return true;
    } catch (err) {
      if (ignoreStale && isStaleExtensionError(err)) {
        dispose();
        return false;
      }
      throw err;
    }
  };

  const applyThinkingLevelForModel = (model: ModelLike | undefined) => {
    if (isDisposed || !model || model.provider !== currentConfig.provider) return;
    const group = currentConfig.groups[model.id];
    if (!group) return;
    const thinkingLevel = resolveGroupThinkingLevel(currentConfig, group);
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

  const handleConfigReload = (result: ConfigLoadResult) => {
    if (isDisposed) return;
    currentLoad = result;
    currentConfig = result.config;

    // Drop stale last-routed entries for removed groups
    for (const groupId of [...lastRoutedByGroup.keys()]) {
      if (!currentConfig.groups[groupId]) {
        lastRoutedByGroup.delete(groupId);
      }
    }

    if (!registerCurrentProvider(true)) {
      return;
    }
    refreshStatus();

    const groupIds = Object.keys(currentConfig.groups);
    if (result.source === "default") {
      runWithActiveCtx((ctx) => {
        notifyWarn(
          ctx,
          `config fallback (${result.reason}): using defaults (${currentConfig.provider}: ${groupIds.join(", ")})`,
        );
      });
    } else if (result.warnings.length > 0) {
      runWithActiveCtx((ctx) => {
        notifyWarn(
          ctx,
          `reloaded ${currentConfig.provider} (${result.warnings.length} warning${result.warnings.length > 1 ? "s" : ""}): ${truncateReason(result.warnings[0] ?? "")}`,
        );
      });
    } else {
      runWithActiveCtx((ctx) => {
        notifyInfo(
          ctx,
          `reloaded ${currentConfig.provider} (${groupIds.length} groups: ${groupIds.join(", ")})`,
        );
      });
    }
  };

  // Synchronous startup registration (no custom slash commands registered)
  registerCurrentProvider(false);

  // Lifecycle hooks
  pi.on("session_start", (_event, ctx) => {
    isDisposed = false;
    latestCtx = ctx;
    activeModelOverride = readFromCtx((c) => c.model);

    // Re-register with real modelRegistry so conservative capability aggregation is accurate
    if (!registerCurrentProvider(true)) {
      return;
    }
    applyThinkingLevelForModel(activeModelOverride);
    refreshStatus();

    if (pendingStartupWarnings.length > 0) {
      const warning = pendingStartupWarnings[0]!;
      if (runWithActiveCtx((activeCtx) => notifyWarn(activeCtx, warning))) {
        pendingStartupWarnings = [];
      }
    }

    if (deps.enableWatcher !== false && !watcher) {
      watcher = new ConfigWatcher(
        configPath,
        currentConfig.watchDebounceMs,
        handleConfigReload,
      );
      watcher.start();
    }
  });

  pi.on("model_select", (event, ctx) => {
    if (isDisposed) return;
    latestCtx = ctx;
    const selected: ModelLike | undefined =
      event?.model ?? readFromCtx((c) => c.model);
    activeModelOverride = selected;
    applyThinkingLevelForModel(selected);
    refreshStatus();
  });

  pi.on("turn_start", (_event, ctx) => {
    if (isDisposed) return;
    latestCtx = ctx;
    const currentModel = readFromCtx((c) => c.model);
    if (currentModel) {
      activeModelOverride = currentModel;
    }
    refreshStatus();
  });

  pi.on("before_agent_start", (_event, ctx) => {
    if (isDisposed) return;
    latestCtx = ctx;
    const currentModel = readFromCtx((c) => c.model);
    if (currentModel) {
      activeModelOverride = currentModel;
    }
    refreshStatus();
  });

  pi.on("session_shutdown", () => {
    dispose();
  });

  return {
    getConfig: () => currentConfig,
    getCircuitBreaker: () => circuitBreaker,
    reloadNow: () => {
      const result = loadConfigSync(configPath);
      handleConfigReload(result);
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
