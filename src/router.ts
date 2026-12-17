import { resolveGroupCandidates } from "./capabilities.js";
import type { ModelCircuitBreaker } from "./circuit-breaker.js";
import {
  resolveGroupCircuitBreakerPolicy,
  resolveGroupFallbackPolicy,
  resolveGroupThinkingLevel,
} from "./config.js";
import { classifyError, extractErrorMessage } from "./error-classifier.js";
import {
  createLocalEventStream,
  getCachedPiAiRuntime,
  loadPiAiRuntime,
} from "./event-stream.js";
import type {
  AssistantMessageEventLike,
  AssistantMessageLike,
  CreateEventStreamFn,
  ModelGroupsConfig,
  ModelLike,
  ModelRegistryLike,
  SimpleStreamOptionsLike,
  StreamSimpleFn,
  ThinkingLevel,
} from "./types.js";

const ALL_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Mirrors @earendil-works/pi-ai getSupportedThinkingLevels without a runtime dependency. */
export function getModelSupportedThinkingLevels(model: ModelLike): ThinkingLevel[] {
  if (!model.reasoning) return ["off"];
  return ALL_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/**
 * Matches the requested thinking level against a candidate model:
 * exact match first, otherwise search downward (high -> low) to the highest
 * supported non-off level, falling back to the nearest higher level if none below.
 */
export function resolveCandidateThinkingLevel(
  model: ModelLike,
  requested: string | undefined,
): ThinkingLevel | undefined {
  if (!requested) return undefined;
  if (!model.reasoning || requested === "off") return "off";

  const available = getModelSupportedThinkingLevels(model);
  if (available.includes(requested as ThinkingLevel)) {
    return requested as ThinkingLevel;
  }

  const requestedIndex = ALL_THINKING_LEVELS.indexOf(requested as ThinkingLevel);
  if (requestedIndex === -1) {
    return available[available.length - 1] ?? "off";
  }

  // Stop at index 1 ("minimal") so an explicit thinking request never silently degrades to "off"
  // when the model supports other thinking levels.
  for (let i = requestedIndex - 1; i >= 1; i--) {
    const candidate = ALL_THINKING_LEVELS[i]!;
    if (available.includes(candidate)) return candidate;
  }

  for (let i = requestedIndex + 1; i < ALL_THINKING_LEVELS.length; i++) {
    const candidate = ALL_THINKING_LEVELS[i]!;
    if (available.includes(candidate)) return candidate;
  }

  return "off";
}

export interface RouteFallbackInfo {
  groupId: string;
  fromModelKey: string;
  toModelKey: string;
  reason: string;
  sessionId?: string;
}

export interface RouteCircuitTripInfo {
  groupId: string;
  modelKey: string;
  consecutiveFailures: number;
  cooldownMs: number;
  reason: string;
  sessionId?: string;
}

export interface RouteActiveInfo {
  groupId: string;
  modelKey: string;
  realModel: ModelLike;
  reenteredFromCooldown: boolean;
  sessionId?: string;
}

export interface CandidateDiagnostic {
  modelKey: string;
  status: "cooldown" | "not_found" | "no_auth" | "failed";
  detail: string;
}

export interface GroupRouterDeps {
  getConfig: () => ModelGroupsConfig;
  getRegistry: (providerName?: string) => ModelRegistryLike | undefined;
  circuitBreaker: ModelCircuitBreaker;
  getCircuitBreaker?: () => ModelCircuitBreaker;
  getPreferredCandidate?: (sessionId: string, groupId: string) => string | undefined;
  getThinkingLevel?: (sessionId?: string) => string | undefined;
  streamSimple?: StreamSimpleFn;
  createEventStream?: CreateEventStreamFn;
  onRouteActive?: (info: RouteActiveInfo) => void;
  onRouteSuccess?: (info: RouteActiveInfo) => void;
  onFallback?: (info: RouteFallbackInfo) => void;
  onCircuitTrip?: (info: RouteCircuitTripInfo) => void;
  onAllFailed?: (
    groupId: string,
    diagnostics: CandidateDiagnostic[],
    sessionId?: string,
  ) => void;
}

export interface ResolvedAuth {
  ok: true;
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface FailedAuth {
  ok: false;
  error: string;
}

export async function resolveCandidateAuth(
  registry: ModelRegistryLike,
  model: ModelLike,
): Promise<ResolvedAuth | FailedAuth> {
  if (typeof registry.getApiKeyAndHeaders === "function") {
    try {
      const auth = await registry.getApiKeyAndHeaders(model);
      if (auth && auth.ok) {
        return { ok: true, apiKey: auth.apiKey, headers: auth.headers };
      }
      return {
        ok: false,
        error: auth?.error || `No credentials available for ${model.provider}/${model.id}`,
      };
    } catch (err) {
      return { ok: false, error: extractErrorMessage(err, "Failed to resolve credentials") };
    }
  }

  if (typeof registry.getApiKey === "function") {
    try {
      const apiKey = await registry.getApiKey(model);
      if (apiKey && apiKey.trim().length > 0) return { ok: true, apiKey };
      return { ok: false, error: `No API key configured for ${model.provider}/${model.id}` };
    } catch (err) {
      return { ok: false, error: extractErrorMessage(err, "Failed to resolve API key") };
    }
  }

  return { ok: false, error: "ModelRegistry does not expose credential resolution methods" };
}

export function isEffectiveOutputEvent(event: AssistantMessageEventLike): boolean {
  switch (event.type) {
    case "text_delta":
    case "thinking_delta":
      return typeof event.delta === "string" && event.delta.length > 0;
    case "toolcall_start":
    case "toolcall_delta":
    case "toolcall_end":
      return true;
    case "text_end":
    case "thinking_end":
      return typeof event.content === "string" && event.content.length > 0;
    default:
      return false;
  }
}

function createErrorAssistantMessage(
  model: Pick<ModelLike, "api" | "provider" | "id">,
  stopReason: "error" | "aborted",
  errorMessage: string,
): AssistantMessageLike {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

function formatRemainingSeconds(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 1000))}s`;
}

type WaitResult<T> =
  | { kind: "value"; value: T }
  | { kind: "aborted" }
  | { kind: "timeout" }
  | { kind: "error"; error: unknown };

function waitFor<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  timeoutMs = 0,
): Promise<WaitResult<T>> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: WaitResult<T>) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => finish({ kind: "aborted" });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs > 0) timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    promise.then(
      (value) => finish({ kind: "value", value }),
      (error) => finish({ kind: "error", error }),
    );
    if (signal?.aborted) finish({ kind: "aborted" });
  });
}

function safeInvokeCallback(fn: () => void): void {
  try {
    fn();
  } catch {
    // Observer callbacks must not abort routing or affect model health.
  }
}

function buildCandidateOptions(
  options: SimpleStreamOptionsLike | undefined,
  model: ModelLike,
  auth: ResolvedAuth | undefined,
  maxRetries: number,
  groupThinkingLevel: string | undefined,
  sessionThinkingLevel: string | undefined,
  signal: AbortSignal,
): SimpleStreamOptionsLike {
  const safe: SimpleStreamOptionsLike = {};
  const safeOptionNames = [
    "temperature",
    "maxTokens",
    "reasoning",
    "toolChoice",
    "thinkingBudgets",
    "deferred",
    "fetch",
    "onPayload",
    "onResponse",
    "onProviderStreamEvent",
    "samplingParams",
    "transport",
    "disableContinuation",
    "sessionId",
    "timeoutMs",
    "websocketConnectTimeoutMs",
    "identity",
    "telemetry",
    "metadata",
    "cacheRetention",
  ];
  for (const key of safeOptionNames) {
    if (options?.[key] !== undefined) safe[key] = options[key];
  }

  safe.signal = signal;
  safe.maxRetries = maxRetries;
  if (maxRetries === 0) safe.maxRetryDelayMs = 0;
  if (options?.maxRetryDelayMs !== undefined && maxRetries > 0) {
    safe.maxRetryDelayMs = options.maxRetryDelayMs;
  }
  if (
    typeof safe.maxTokens === "number" &&
    Number.isFinite(model.maxTokens) &&
    model.maxTokens > 0
  ) {
    safe.maxTokens = Math.min(safe.maxTokens, model.maxTokens);
  }
  if (auth?.apiKey !== undefined) safe.apiKey = auth.apiKey;
  if (auth?.headers) safe.headers = { ...auth.headers };

  const requestedThinking =
    typeof options?.reasoning === "string"
      ? options.reasoning
      : options && Object.prototype.hasOwnProperty.call(options, "reasoning")
        ? "off"
        : sessionThinkingLevel ?? groupThinkingLevel;
  const resolvedThinking = resolveCandidateThinkingLevel(model, requestedThinking);
  if (!resolvedThinking || resolvedThinking === "off") {
    delete safe.reasoning;
  } else {
    safe.reasoning = resolvedThinking;
  }
  return safe;
}

export function createGroupStreamRouter(deps: GroupRouterDeps): StreamSimpleFn {
  return (virtualModel, context, options) => {
    const createStream =
      deps.createEventStream ??
      getCachedPiAiRuntime()?.createAssistantMessageEventStream ??
      createLocalEventStream;
    const outer = createStream();
    const callerSignal = options?.signal;

    void (async () => {
      const finishWithError = (
        model: Pick<ModelLike, "api" | "provider" | "id">,
        reason: "error" | "aborted",
        message: string,
      ) => {
        const result = createErrorAssistantMessage(model, reason, message);
        outer.push({ type: "error", reason, error: result });
        outer.end(result);
      };

      try {
        if (callerSignal?.aborted) {
          finishWithError(virtualModel, "aborted", "Request aborted by user.");
          return;
        }

        const config = deps.getConfig();
        const group = config.groups[virtualModel.id];
        if (!group) {
          finishWithError(
            virtualModel,
            "error",
            `Model group "${virtualModel.provider}/${virtualModel.id}" is not defined in configuration.`,
          );
          return;
        }

        const registry = deps.getRegistry(virtualModel.provider);
        if (!registry) {
          finishWithError(
            virtualModel,
            "error",
            `Pi modelRegistry is unavailable for group "${group.id}" (session not initialized or already closed).`,
          );
          return;
        }

        const circuitBreaker = deps.getCircuitBreaker?.() ?? deps.circuitBreaker;
        const nativeDispatcher = !deps.streamSimple && typeof registry.streamSimple === "function";
        let streamSimple: StreamSimpleFn | undefined;
        if (deps.streamSimple) streamSimple = deps.streamSimple;
        else if (registry.streamSimple) streamSimple = registry.streamSimple.bind(registry);
        else streamSimple = getCachedPiAiRuntime()?.streamSimple;
        if (!streamSimple && !nativeDispatcher) {
          const runtime = await loadPiAiRuntime();
          streamSimple = runtime?.streamSimple;
        }
        if (!streamSimple) {
          finishWithError(
            virtualModel,
            "error",
            `Unable to resolve a streamSimple dispatcher for model group "${group.id}".`,
          );
          return;
        }

        const cbPolicy = resolveGroupCircuitBreakerPolicy(config, group);
        const fbPolicy = resolveGroupFallbackPolicy(config, group);
        const groupThinkingLevel = resolveGroupThinkingLevel(config, group);
        const sessionId = typeof options?.sessionId === "string" ? options.sessionId : undefined;
        const { candidates, unresolved } = resolveGroupCandidates(group, config, registry);
        const preferred = sessionId
          ? deps.getPreferredCandidate?.(sessionId, group.id)
          : undefined;
        const orderedCandidates = preferred
          ? [
              ...candidates.filter((candidate) => candidate.modelKey === preferred),
              ...candidates.filter((candidate) => candidate.modelKey !== preferred),
            ]
          : candidates;
        const diagnostics: CandidateDiagnostic[] = unresolved.map((item) => ({
          modelKey: item.selector,
          status: "not_found",
          detail: item.detail,
        }));
        let lastFailedCandidate: {
          modelKey: string;
          reason: string;
          errorEvent: AssistantMessageEventLike;
          errorMessage: AssistantMessageLike;
        } | null = null;

        for (const { modelKey: candidateKey, model: realModel } of orderedCandidates) {
          if (callerSignal?.aborted) {
            finishWithError(realModel, "aborted", "Request aborted by user.");
            return;
          }

          const permit = circuitBreaker.acquire(candidateKey, cbPolicy);
          if (!permit.available) {
            diagnostics.push({
              modelKey: candidateKey,
              status: "cooldown",
              detail: permit.remainingMs > 0
                ? `circuit open (${formatRemainingSeconds(permit.remainingMs)} remaining)`
                : permit.halfOpen
                  ? "half-open request already in flight"
                  : "concurrent request limit reached",
            });
            continue;
          }

          if (lastFailedCandidate) {
            const failed = lastFailedCandidate;
            safeInvokeCallback(() =>
              deps.onFallback?.({
                groupId: group.id,
                fromModelKey: failed.modelKey,
                toModelKey: candidateKey,
                reason: failed.reason,
                ...(sessionId ? { sessionId } : {}),
              }),
            );
            if (fbPolicy.fallbackDelayMs > 0) {
              let delayTimer: NodeJS.Timeout | undefined;
              const delay = await waitFor(
                new Promise<void>((resolve) => { delayTimer = setTimeout(resolve, fbPolicy.fallbackDelayMs); }),
                callerSignal,
              );
              if (delayTimer) clearTimeout(delayTimer);
              if (delay.kind !== "value") {
                permit.release();
                finishWithError(realModel, "aborted", "Request aborted by user.");
                return;
              }
            }
          }

          const attemptController = new AbortController();
          const onCallerAbort = () => attemptController.abort(callerSignal?.reason);
          callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
          let timedOutByRouter = false;
          const startedAt = Date.now();
          const deadline = fbPolicy.firstOutputTimeoutMs > 0
            ? startedAt + fbPolicy.firstOutputTimeoutMs
            : null;
          let attemptFinished = false;
          let hasEmittedOutput = false;
          let activeNotified = false;
          const preOutputBuffer: AssistantMessageEventLike[] = [];
          let streamHandledTerminal = false;

          const remainingFirstOutputMs = () =>
            deadline === null ? 0 : Math.max(1, deadline - Date.now());
          const notifyActive = () => {
            if (activeNotified) return;
            activeNotified = true;
            const info: RouteActiveInfo = {
              groupId: group.id,
              modelKey: candidateKey,
              realModel,
              reenteredFromCooldown: permit.reenteredFromCooldown,
              ...(sessionId ? { sessionId } : {}),
            };
            safeInvokeCallback(() => deps.onRouteActive?.(info));
          };
          const markSuccess = () => {
            if (attemptFinished) return;
            attemptFinished = true;
            permit.success();
            const info: RouteActiveInfo = {
              groupId: group.id,
              modelKey: candidateKey,
              realModel,
              reenteredFromCooldown: permit.reenteredFromCooldown,
              ...(sessionId ? { sessionId } : {}),
            };
            safeInvokeCallback(() => deps.onRouteSuccess?.(info));
          };
          const closeAttempt = (success = false) => {
            if (attemptFinished) return;
            attemptFinished = true;
            if (success) permit.success();
            else permit.release();
          };
          const stopInner = (iterator: AsyncIterator<AssistantMessageEventLike> | undefined) => {
            attemptController.abort();
            if (iterator?.return) {
              try { void Promise.resolve(iterator.return()).catch(() => undefined); } catch { /* best effort */ }
            }
          };

          const handleAttemptError = (
            errorEvent: AssistantMessageEventLike | null,
            thrownError: unknown,
          ):
            | { action: "stop" }
            | {
                action: "fallback";
                reason: string;
                errorEvent: AssistantMessageEventLike;
                errorMessage: AssistantMessageLike;
              } => {
            const errObj = errorEvent && "error" in errorEvent
              ? errorEvent.error as AssistantMessageLike | undefined
              : undefined;
            const eventReason = errorEvent && "reason" in errorEvent && typeof errorEvent.reason === "string"
              ? errorEvent.reason
              : undefined;
            const classification = classifyError({
              error: thrownError ?? errObj,
              errorMessage: errObj?.errorMessage,
              stopReason: errObj?.stopReason,
              eventReason,
              callerAborted: Boolean(callerSignal?.aborted),
              timedOutByRouter,
              policy: fbPolicy,
            });

            let failureResult: ReturnType<typeof permit.failure>;
            if (classification.countCircuit) {
              attemptFinished = true;
              failureResult = permit.failure(classification.message);
              if (failureResult.tripped) {
                safeInvokeCallback(() =>
                  deps.onCircuitTrip?.({
                    groupId: group.id,
                    modelKey: candidateKey,
                    consecutiveFailures: failureResult.consecutiveFailures,
                    cooldownMs: failureResult.cooldownMs,
                    reason: classification.message,
                    ...(sessionId ? { sessionId } : {}),
                  }),
                );
              }
            } else {
              closeAttempt(false);
            }

            const stopReason = classification.kind === "abort" ? "aborted" : "error";
            const finalErrMsg = errObj && !timedOutByRouter && !callerSignal?.aborted
              ? errObj
              : createErrorAssistantMessage(realModel, stopReason, classification.message);
            const finalEvent: AssistantMessageEventLike = errorEvent && !timedOutByRouter && !callerSignal?.aborted
              ? errorEvent
              : { type: "error", reason: stopReason, error: finalErrMsg };

            if (hasEmittedOutput || classification.kind === "abort" || !classification.allowFallback) {
              outer.push(finalEvent);
              outer.end(finalErrMsg);
              return { action: "stop" };
            }
            diagnostics.push({
              modelKey: candidateKey,
              status: "failed",
              detail: classification.message,
            });
            return {
              action: "fallback",
              reason: classification.message,
              errorEvent: finalEvent,
              errorMessage: finalErrMsg,
            };
          };

          let innerIterator: AsyncIterator<AssistantMessageEventLike> | undefined;
          try {
            let auth: ResolvedAuth | undefined;
            if (!nativeDispatcher) {
              const authWait = await waitFor(
                resolveCandidateAuth(registry, realModel),
                callerSignal,
                remainingFirstOutputMs(),
              );
              if (authWait.kind === "aborted") {
                closeAttempt(false);
                finishWithError(realModel, "aborted", "Request aborted by user.");
                return;
              }
              if (authWait.kind === "timeout") {
                timedOutByRouter = true;
                attemptController.abort(new Error(`First-output timeout while resolving credentials for ${candidateKey}`));
                const outcome = handleAttemptError(null, new Error(`First-output timeout while resolving credentials for ${candidateKey}`));
                if (outcome.action === "stop") return;
                lastFailedCandidate = {
                  modelKey: candidateKey,
                  reason: outcome.reason,
                  errorEvent: outcome.errorEvent,
                  errorMessage: outcome.errorMessage,
                };
                continue;
              }
              if (authWait.kind === "error") throw authWait.error;
              if (!authWait.value.ok) {
                diagnostics.push({ modelKey: candidateKey, status: "no_auth", detail: authWait.value.error });
                closeAttempt(false);
                continue;
              }
              auth = authWait.value;
            }

            if (callerSignal?.aborted) {
              closeAttempt(false);
              finishWithError(realModel, "aborted", "Request aborted by user.");
              return;
            }

            const candidateOptions = buildCandidateOptions(
              options,
              realModel,
              auth,
              fbPolicy.maxRetries,
              groupThinkingLevel,
              sessionId ? deps.getThinkingLevel?.(sessionId) : undefined,
              attemptController.signal,
            );
            const inner = streamSimple(realModel, context, candidateOptions);
            innerIterator = inner[Symbol.asyncIterator]();

            while (true) {
              const next: WaitResult<IteratorResult<AssistantMessageEventLike>> =
                !hasEmittedOutput && deadline !== null && Date.now() >= deadline
                  ? { kind: "timeout" }
                  : await waitFor(
                      Promise.resolve(innerIterator.next()),
                      callerSignal,
                      hasEmittedOutput ? 0 : remainingFirstOutputMs(),
                    );
              if (next.kind === "aborted") {
                stopInner(innerIterator);
                const outcome = handleAttemptError(null, new Error("Request aborted by user."));
                if (outcome.action === "stop") return;
                lastFailedCandidate = {
                  modelKey: candidateKey,
                  reason: outcome.reason,
                  errorEvent: outcome.errorEvent,
                  errorMessage: outcome.errorMessage,
                };
                break;
              }
              if (next.kind === "timeout") {
                timedOutByRouter = true;
                const timeoutError = new Error(`First-output timeout after ${fbPolicy.firstOutputTimeoutMs}ms for ${candidateKey}`);
                stopInner(innerIterator);
                const outcome = handleAttemptError(null, timeoutError);
                if (outcome.action === "stop") return;
                lastFailedCandidate = {
                  modelKey: candidateKey,
                  reason: outcome.reason,
                  errorEvent: outcome.errorEvent,
                  errorMessage: outcome.errorMessage,
                };
                break;
              }
              if (next.kind === "error") throw next.error;
              if (callerSignal?.aborted) throw new Error("Request aborted by user.");
              if (next.value.done) break;

              const event = next.value.value;
              if (event.type === "error") {
                streamHandledTerminal = true;
                stopInner(innerIterator);
                const outcome = handleAttemptError(event, null);
                if (outcome.action === "stop") return;
                lastFailedCandidate = {
                  modelKey: candidateKey,
                  reason: outcome.reason,
                  errorEvent: outcome.errorEvent,
                  errorMessage: outcome.errorMessage,
                };
                break;
              }

              if (event.type === "done") {
                streamHandledTerminal = true;
                const message = "message" in event ? event.message as AssistantMessageLike : undefined;
                const doneReason = "reason" in event && typeof event.reason === "string"
                  ? event.reason
                  : undefined;
                if (
                  message?.stopReason === "error" ||
                  message?.stopReason === "aborted" ||
                  doneReason === "error" ||
                  doneReason === "aborted"
                ) {
                  const outcome = handleAttemptError(
                    { type: "error", reason: message?.stopReason === "aborted" || doneReason === "aborted" ? "aborted" : "error", error: message },
                    null,
                  );
                  if (outcome.action === "stop") return;
                  lastFailedCandidate = {
                    modelKey: candidateKey,
                    reason: outcome.reason,
                    errorEvent: outcome.errorEvent,
                    errorMessage: outcome.errorMessage,
                  };
                  break;
                }
                notifyActive();
                for (const buffered of preOutputBuffer) outer.push(buffered);
                preOutputBuffer.length = 0;
                if (!message) throw new Error("Upstream done event is missing its final message");
                outer.push(event);
                outer.end(message);
                markSuccess();
                return;
              }

              if (!hasEmittedOutput && isEffectiveOutputEvent(event)) {
                hasEmittedOutput = true;
                notifyActive();
                for (const buffered of preOutputBuffer) outer.push(buffered);
                preOutputBuffer.length = 0;
                outer.push(event);
              } else if (hasEmittedOutput) {
                outer.push(event);
              } else {
                preOutputBuffer.push(event);
              }
            }

            if (!streamHandledTerminal && !attemptFinished) {
              const resultWait = await waitFor(
                inner.result(),
                callerSignal,
                hasEmittedOutput ? 0 : remainingFirstOutputMs(),
              );
              if (resultWait.kind === "aborted") {
                stopInner(innerIterator);
                const outcome = handleAttemptError(null, new Error("Request aborted by user."));
                if (outcome.action === "stop") return;
                lastFailedCandidate = {
                  modelKey: candidateKey,
                  reason: outcome.reason,
                  errorEvent: outcome.errorEvent,
                  errorMessage: outcome.errorMessage,
                };
              } else if (resultWait.kind === "timeout") {
                timedOutByRouter = true;
                const timeoutError = new Error(`First-output timeout after ${fbPolicy.firstOutputTimeoutMs}ms for ${candidateKey}`);
                stopInner(innerIterator);
                const outcome = handleAttemptError(null, timeoutError);
                if (outcome.action === "stop") return;
                lastFailedCandidate = {
                  modelKey: candidateKey,
                  reason: outcome.reason,
                  errorEvent: outcome.errorEvent,
                  errorMessage: outcome.errorMessage,
                };
              } else if (resultWait.kind === "error") {
                throw resultWait.error;
              } else {
                if (callerSignal?.aborted) throw new Error("Request aborted by user.");
                const finalResult = resultWait.value;
                if (finalResult.stopReason === "error" || finalResult.stopReason === "aborted") {
                  const outcome = handleAttemptError(
                    { type: "error", reason: finalResult.stopReason, error: finalResult },
                    null,
                  );
                  if (outcome.action === "stop") return;
                  lastFailedCandidate = {
                    modelKey: candidateKey,
                    reason: outcome.reason,
                    errorEvent: outcome.errorEvent,
                    errorMessage: outcome.errorMessage,
                  };
                } else {
                  notifyActive();
                  for (const buffered of preOutputBuffer) outer.push(buffered);
                  preOutputBuffer.length = 0;
                  outer.push({ type: "done", reason: finalResult.stopReason || "stop", message: finalResult });
                  outer.end(finalResult);
                  markSuccess();
                  return;
                }
              }
            }
          } catch (err) {
            if (innerIterator) stopInner(innerIterator);
            const outcome = handleAttemptError(null, err);
            if (outcome.action === "stop") return;
            lastFailedCandidate = {
              modelKey: candidateKey,
              reason: outcome.reason,
              errorEvent: outcome.errorEvent,
              errorMessage: outcome.errorMessage,
            };
          } finally {
            callerSignal?.removeEventListener("abort", onCallerAbort);
            if (!attemptFinished) closeAttempt(false);
          }
        }

        safeInvokeCallback(() => deps.onAllFailed?.(group.id, diagnostics, sessionId));
        if (lastFailedCandidate) {
          outer.push(lastFailedCandidate.errorEvent);
          outer.end(lastFailedCandidate.errorMessage);
          return;
        }

        const summaryLines = diagnostics.length > 0
          ? diagnostics.map((item) => `  - ${item.modelKey}: [${item.status}] ${item.detail}`).join("\n")
          : "  (no candidate models configured)";
        finishWithError(
          virtualModel,
          "error",
          `All candidate models in group "${config.provider}/${group.id}" are unavailable:\n${summaryLines}`,
        );
      } catch (err) {
        const stopReason = callerSignal?.aborted ? "aborted" : "error";
        const msg = createErrorAssistantMessage(
          virtualModel,
          stopReason,
          extractErrorMessage(
            err,
            `Unexpected error while routing model group "${virtualModel.provider}/${virtualModel.id}".`,
          ),
        );
        outer.push({ type: "error", reason: stopReason, error: msg });
        outer.end(msg);
      }
    })();

    return outer;
  };
}
