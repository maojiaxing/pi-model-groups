import type { FallbackPolicy } from "./types.js";

export type ErrorClassificationKind = "abort" | "ignored" | "fallbackable";

export interface ErrorClassification {
  kind: ErrorClassificationKind;
  countCircuit: boolean;
  allowFallback: boolean;
  message: string;
  matchedPattern?: string;
}

export interface ClassifyErrorInput {
  error?: unknown;
  errorMessage?: string;
  stopReason?: string;
  eventReason?: string;
  callerAborted: boolean;
  timedOutByRouter: boolean;
  policy: FallbackPolicy;
}

export function extractErrorMessage(
  error: unknown,
  fallbackMessage = "Upstream provider error",
): string {
  if (typeof error === "string" && error.trim().length > 0) {
    return error.trim();
  }
  if (error instanceof Error) {
    const parts: string[] = [];
    const status = (error as { status?: unknown }).status;
    const code = (error as { code?: unknown }).code;
    if (typeof status === "number") {
      parts.push(`HTTP ${status}`);
    }
    if (typeof code === "string" && code.length > 0 && !error.message.includes(code)) {
      parts.push(code);
    }
    if (error.message && error.message.trim().length > 0) {
      parts.push(error.message.trim());
    }
    return parts.length > 0 ? parts.join(": ") : error.name || fallbackMessage;
  }
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    if (typeof record.errorMessage === "string" && record.errorMessage.trim().length > 0) {
      return record.errorMessage.trim();
    }
    if (typeof record.message === "string" && record.message.trim().length > 0) {
      return record.message.trim();
    }
  }
  return fallbackMessage;
}

function isAbortException(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "AbortError" ||
    (error as { code?: unknown }).code === "ABORT_ERR"
  );
}

export function classifyError(input: ClassifyErrorInput): ErrorClassification {
  const rawMessage =
    input.errorMessage?.trim() ||
    extractErrorMessage(input.error, input.eventReason || "Upstream provider error");

  // 1. User/caller cancellation always takes top priority
  if (input.callerAborted) {
    return {
      kind: "abort",
      countCircuit: false,
      allowFallback: false,
      message: rawMessage || "Request aborted by user",
    };
  }

  // 2. Internal first-output timeout is explicitly fallbackable (never treated as user abort)
  if (input.timedOutByRouter) {
    return {
      kind: "fallbackable",
      countCircuit: true,
      allowFallback: true,
      message: rawMessage || "First-output timeout exceeded",
    };
  }

  // 3. Upstream abort signal / AbortError not initiated by router timeout
  if (
    input.eventReason === "aborted" ||
    input.stopReason === "aborted" ||
    isAbortException(input.error)
  ) {
    return {
      kind: "abort",
      countCircuit: false,
      allowFallback: false,
      message: rawMessage || "Request aborted",
    };
  }

  // 4. Configurable ignorePatterns (e.g. HTTP 400 invalid params / context_length_exceeded)
  for (const pattern of input.policy.ignorePatterns) {
    try {
      const regex = new RegExp(pattern, "i");
      if (regex.test(rawMessage)) {
        return {
          kind: "ignored",
          countCircuit: input.policy.ignoreBehavior.countCircuit,
          allowFallback: input.policy.ignoreBehavior.fallback,
          message: rawMessage,
          matchedPattern: pattern,
        };
      }
    } catch {
      // Ignore malformed regex patterns safely
    }
  }

  // 5. Default: retryable / fallbackable upstream failure (429, 5xx, network, rate limit, etc.)
  return {
    kind: "fallbackable",
    countCircuit: true,
    allowFallback: true,
    message: rawMessage,
  };
}
