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
} from "./types.js";

export interface RouteFallbackInfo {
  groupId: string;
  fromModelKey: string;
  toModelKey: string;
  reason: string;
}

export interface RouteCircuitTripInfo {
  groupId: string;
  modelKey: string;
  consecutiveFailures: number;
  cooldownMs: number;
  reason: string;
}

export interface RouteActiveInfo {
  groupId: string;
  modelKey: string;
  realModel: ModelLike;
  reenteredFromCooldown: boolean;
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
  streamSimple?: StreamSimpleFn;
  createEventStream?: CreateEventStreamFn;
  onRouteActive?: (info: RouteActiveInfo) => void;
  onFallback?: (info: RouteFallbackInfo) => void;
  onCircuitTrip?: (info: RouteCircuitTripInfo) => void;
  onAllFailed?: (groupId: string, diagnostics: CandidateDiagnostic[]) => void;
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
        return {
          ok: true,
          apiKey: auth.apiKey,
          headers: auth.headers,
        };
      }
      return {
        ok: false,
        error: auth?.error || `No credentials available for ${model.provider}/${model.id}`,
      };
    } catch (err) {
      return {
        ok: false,
        error: extractErrorMessage(err, "Failed to resolve credentials"),
      };
    }
  }

  if (typeof registry.getApiKey === "function") {
    try {
      const apiKey = await registry.getApiKey(model);
      if (apiKey && apiKey.trim().length > 0) {
        return { ok: true, apiKey };
      }
      return {
        ok: false,
        error: `No API key configured for ${model.provider}/${model.id}`,
      };
    } catch (err) {
      return {
        ok: false,
        error: extractErrorMessage(err, "Failed to resolve API key"),
      };
    }
  }

  return {
    ok: false,
    error: "ModelRegistry does not expose credential resolution methods",
  };
}

export function isEffectiveOutputEvent(event: AssistantMessageEventLike): boolean {
  switch (event.type) {
    case "text_delta":
      return typeof event.delta === "string" && event.delta.length > 0;
    case "thinking_delta":
      return typeof event.delta === "string" && event.delta.length > 0;
    case "toolcall_start":
    case "toolcall_delta":
    case "toolcall_end":
      return true;
    case "text_end":
      return typeof event.content === "string" && event.content.length > 0;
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

function waitWithAbort(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (delayMs <= 0) {
    return Promise.resolve(!signal?.aborted);
  }
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createGroupStreamRouter(deps: GroupRouterDeps): StreamSimpleFn {
  return (virtualModel, context, options) => {
    const createStream =
      deps.createEventStream ??
      getCachedPiAiRuntime()?.createAssistantMessageEventStream ??
      createLocalEventStream;

    const outer = createStream();

    const safeInvokeCallback = (fn: () => void) => {
      try {
        fn();
      } catch {
        // Observer/UI callbacks must never abort streaming, trip circuit breakers, or crash the process
      }
    };

    void (async () => {
      try {
        // Respect caller cancellation before touching extension context, registry, or candidates
        if (options?.signal?.aborted) {
          const msg = createErrorAssistantMessage(
            virtualModel,
            "aborted",
            "Request aborted by user.",
          );
          outer.push({ type: "error", reason: "aborted", error: msg });
          outer.end(msg);
          return;
        }

        const config = deps.getConfig();
        const group = config.groups[virtualModel.id];

        if (!group) {
          const msg = createErrorAssistantMessage(
            virtualModel,
            "error",
            `Model group "${virtualModel.provider}/${virtualModel.id}" is not defined in configuration.`,
          );
          outer.push({ type: "error", reason: "error", error: msg });
          outer.end(msg);
          return;
        }

        const registry = deps.getRegistry(virtualModel.provider);
        if (!registry) {
          const msg = createErrorAssistantMessage(
            virtualModel,
            "error",
            `Pi modelRegistry is unavailable for group "${group.id}" (session not initialized or already closed).`,
          );
          outer.push({ type: "error", reason: "error", error: msg });
          outer.end(msg);
          return;
        }

        const circuitBreaker = deps.getCircuitBreaker?.() ?? deps.circuitBreaker;

        // Resolve real streamSimple function (injected for tests, or from @earendil-works/pi-ai)
        let realStreamSimple = deps.streamSimple ?? getCachedPiAiRuntime()?.streamSimple;
        if (!realStreamSimple) {
          const runtime = await loadPiAiRuntime();
          realStreamSimple = runtime?.streamSimple;
        }
        if (!realStreamSimple) {
          const msg = createErrorAssistantMessage(
            virtualModel,
            "error",
            `Unable to load streamSimple from @earendil-works/pi-ai.`,
          );
          outer.push({ type: "error", reason: "error", error: msg });
          outer.end(msg);
          return;
        }

        // Re-check caller cancellation in case abort occurred while loading runtime
        if (options?.signal?.aborted) {
          const msg = createErrorAssistantMessage(
            virtualModel,
            "aborted",
            "Request aborted by user.",
          );
          outer.push({ type: "error", reason: "aborted", error: msg });
          outer.end(msg);
          return;
        }

      const cbPolicy = resolveGroupCircuitBreakerPolicy(config, group);
      const fbPolicy = resolveGroupFallbackPolicy(config, group);
      const groupThinkingLevel = resolveGroupThinkingLevel(config, group);

      const { candidates, unresolved } = resolveGroupCandidates(
        group,
        config,
        registry,
      );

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

      for (const resolvedCandidate of candidates) {
        const { modelKey: candidateKey, model: realModel } = resolvedCandidate;

        // 1. Check circuit breaker (cooldown expiry returns model directly to active list without probing)
        const availability = circuitBreaker.checkAvailability(
          candidateKey,
          cbPolicy,
        );
        if (!availability.available) {
          diagnostics.push({
            modelKey: candidateKey,
            status: "cooldown",
            detail: `circuit open (${formatRemainingSeconds(availability.remainingMs)} remaining)`,
          });
          continue;
        }

        // 2. Resolve credentials (supports both getApiKeyAndHeaders and legacy getApiKey)
        const auth = await resolveCandidateAuth(registry, realModel);
        if (!auth.ok) {
          diagnostics.push({
            modelKey: candidateKey,
            status: "no_auth",
            detail: auth.error,
          });
          continue;
        }

        // Notify fallback transition & wait configured interval before calling next model
        if (lastFailedCandidate) {
          const failedCandidate = lastFailedCandidate;
          safeInvokeCallback(() =>
            deps.onFallback?.({
              groupId: group.id,
              fromModelKey: failedCandidate.modelKey,
              toModelKey: candidateKey,
              reason: failedCandidate.reason,
            }),
          );

          if (fbPolicy.fallbackDelayMs > 0) {
            const proceeded = await waitWithAbort(
              fbPolicy.fallbackDelayMs,
              options?.signal,
            );
            if (!proceeded) {
              const msg = createErrorAssistantMessage(
                realModel,
                "aborted",
                "Request aborted by user.",
              );
              outer.push({ type: "error", reason: "aborted", error: msg });
              outer.end(msg);
              return;
            }
          }
        }

        // 4. Prepare per-attempt AbortController & first-output timeout
        const attemptController = new AbortController();
        let timedOutByRouter = false;
        let firstOutputTimer: NodeJS.Timeout | null = null;

        const callerSignal = options?.signal;
        const onCallerAbort = () => {
          attemptController.abort(callerSignal?.reason);
        };
        if (callerSignal) {
          if (callerSignal.aborted) {
            const msg = createErrorAssistantMessage(
              realModel,
              "aborted",
              "Request aborted by user.",
            );
            outer.push({ type: "error", reason: "aborted", error: msg });
            outer.end(msg);
            return;
          }
          callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        }

        const clearFirstOutputTimer = () => {
          if (firstOutputTimer) {
            clearTimeout(firstOutputTimer);
            firstOutputTimer = null;
          }
        };

        if (fbPolicy.firstOutputTimeoutMs > 0) {
          firstOutputTimer = setTimeout(() => {
            timedOutByRouter = true;
            attemptController.abort(
              new Error(
                `First-output timeout after ${fbPolicy.firstOutputTimeoutMs}ms for ${candidateKey}`,
              ),
            );
          }, fbPolicy.firstOutputTimeoutMs);
        }

        // 5. Build protocol-safe candidate options (never leak virtual apiKey or unsupported reasoning)
        const candidateOptions: SimpleStreamOptionsLike = {
          ...(options ?? {}),
          signal: attemptController.signal,
          maxRetries: fbPolicy.maxRetries,
          ...(fbPolicy.maxRetries === 0 ? { maxRetryDelayMs: 0 } : {}),
        };
        if (auth.apiKey !== undefined) {
          candidateOptions.apiKey = auth.apiKey;
        } else {
          delete candidateOptions.apiKey;
        }
        if (auth.headers || options?.headers) {
          candidateOptions.headers = {
            ...(options?.headers ?? {}),
            ...(auth.headers ?? {}),
          };
        }
        if (!realModel.reasoning) {
          delete candidateOptions.reasoning;
        } else if (
          candidateOptions.reasoning === undefined &&
          groupThinkingLevel &&
          groupThinkingLevel !== "off"
        ) {
          candidateOptions.reasoning = groupThinkingLevel;
        }

        const preOutputBuffer: AssistantMessageEventLike[] = [];
        let hasEmittedOutput = false;
        let streamHandledTerminal = false;
        let activeNotified = false;

        const notifyRouteActiveOnce = () => {
          if (!activeNotified) {
            activeNotified = true;
            safeInvokeCallback(() =>
              deps.onRouteActive?.({
                groupId: group.id,
                modelKey: candidateKey,
                realModel,
                reenteredFromCooldown: availability.reenteredFromCooldown,
              }),
            );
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
          clearFirstOutputTimer();

          const errObj =
            errorEvent && "error" in errorEvent
              ? (errorEvent.error as AssistantMessageLike | undefined)
              : undefined;
          const eventReason =
            errorEvent && "reason" in errorEvent && typeof errorEvent.reason === "string"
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

          if (classification.countCircuit) {
            const failRes = circuitBreaker.recordFailure(
              candidateKey,
              classification.message,
              cbPolicy,
            );
            if (failRes.tripped) {
              safeInvokeCallback(() =>
                deps.onCircuitTrip?.({
                  groupId: group.id,
                  modelKey: candidateKey,
                  consecutiveFailures: failRes.consecutiveFailures,
                  cooldownMs: failRes.cooldownMs,
                  reason: classification.message,
                }),
              );
            }
          }

          const stopReason =
            classification.kind === "abort" ? "aborted" : "error";
          const finalErrMsg: AssistantMessageLike =
            errObj && !timedOutByRouter
              ? errObj
              : createErrorAssistantMessage(
                  realModel,
                  stopReason,
                  classification.message,
                );
          const finalEvent: AssistantMessageEventLike =
            errorEvent && !timedOutByRouter
              ? errorEvent
              : {
                  type: "error",
                  reason: stopReason,
                  error: finalErrMsg,
                };

          // Mid-stream dirty-splice protection: NEVER switch candidates once output has started
          if (hasEmittedOutput) {
            outer.push(finalEvent);
            outer.end(finalErrMsg);
            return { action: "stop" };
          }

          // Pre-output error: abort or non-fallbackable ignored error stops immediately
          if (classification.kind === "abort" || !classification.allowFallback) {
            outer.push(finalEvent);
            outer.end(finalErrMsg);
            return { action: "stop" };
          }

          // Pre-output fallbackable error: discard preOutputBuffer and try next candidate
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

        try {
          const inner = realStreamSimple(realModel, context, candidateOptions);

          for await (const event of inner) {
            if (event.type === "error") {
              streamHandledTerminal = true;
              const outcome = handleAttemptError(event, null);
              if (outcome.action === "stop") {
                return;
              }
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
              clearFirstOutputTimer();
              notifyRouteActiveOnce();
              if (!hasEmittedOutput && preOutputBuffer.length > 0) {
                for (const buffered of preOutputBuffer) {
                  outer.push(buffered);
                }
                preOutputBuffer.length = 0;
              }
              outer.push(event);
              const finalMsg =
                "message" in event
                  ? (event.message as AssistantMessageLike)
                  : undefined;
              outer.end(finalMsg);
              circuitBreaker.recordSuccess(candidateKey);
              return;
            }

            if (!hasEmittedOutput) {
              if (isEffectiveOutputEvent(event)) {
                hasEmittedOutput = true;
                clearFirstOutputTimer();
                notifyRouteActiveOnce();
                for (const buffered of preOutputBuffer) {
                  outer.push(buffered);
                }
                preOutputBuffer.length = 0;
                outer.push(event);
              } else {
                preOutputBuffer.push(event);
              }
            } else {
              outer.push(event);
            }
          }

          // Handle providers that end async iteration without emitting an explicit done/error event
          if (!streamHandledTerminal) {
            const finalResult = await inner.result();
            if (
              finalResult.stopReason === "error" ||
              finalResult.stopReason === "aborted"
            ) {
              const outcome = handleAttemptError(
                {
                  type: "error",
                  reason: finalResult.stopReason,
                  error: finalResult,
                },
                null,
              );
              if (outcome.action === "stop") {
                return;
              }
              lastFailedCandidate = {
                modelKey: candidateKey,
                reason: outcome.reason,
                errorEvent: outcome.errorEvent,
                errorMessage: outcome.errorMessage,
              };
            } else {
              clearFirstOutputTimer();
              notifyRouteActiveOnce();
              if (!hasEmittedOutput && preOutputBuffer.length > 0) {
                for (const buffered of preOutputBuffer) {
                  outer.push(buffered);
                }
                preOutputBuffer.length = 0;
              }
              outer.push({
                type: "done",
                reason: finalResult.stopReason || "stop",
                message: finalResult,
              });
              outer.end(finalResult);
              circuitBreaker.recordSuccess(candidateKey);
              return;
            }
          }
        } catch (err) {
          const outcome = handleAttemptError(null, err);
          if (outcome.action === "stop") {
            return;
          }
          lastFailedCandidate = {
            modelKey: candidateKey,
            reason: outcome.reason,
            errorEvent: outcome.errorEvent,
            errorMessage: outcome.errorMessage,
          };
        } finally {
          clearFirstOutputTimer();
          if (callerSignal) {
            callerSignal.removeEventListener("abort", onCallerAbort);
          }
        }
      }

      // All candidates exhausted (skipped or failed before first output)
      safeInvokeCallback(() => deps.onAllFailed?.(group.id, diagnostics));

      // If at least one candidate was invoked and failed, passthrough the last failure verbatim
      if (lastFailedCandidate) {
        outer.push(lastFailedCandidate.errorEvent);
        outer.end(lastFailedCandidate.errorMessage);
        return;
      }

      const summaryLines =
        diagnostics.length > 0
          ? diagnostics
              .map((d) => `  - ${d.modelKey}: [${d.status}] ${d.detail}`)
              .join("\n")
          : "  (no candidate models configured)";

      const exhaustedMsg = createErrorAssistantMessage(
        virtualModel,
        "error",
        `All candidate models in group "${config.provider}/${group.id}" are unavailable:\n${summaryLines}`,
      );
      outer.push({ type: "error", reason: "error", error: exhaustedMsg });
      outer.end(exhaustedMsg);
      } catch (err) {
        const stopReason = options?.signal?.aborted ? "aborted" : "error";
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
