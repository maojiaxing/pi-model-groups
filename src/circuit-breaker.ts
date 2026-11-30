import type { CircuitBreakerPolicy, DecayStrategy } from "./types.js";

export interface ModelCircuitState {
  modelKey: string;
  consecutiveFailures: number;
  openUntil: number | null;
  lastError?: string;
  lastFailureAt?: number;
  lastSuccessAt?: number;
  totalFailures: number;
  totalTrips: number;
}

export interface AvailabilityResult {
  available: boolean;
  reenteredFromCooldown: boolean;
  consecutiveFailures: number;
  previousFailures?: number;
  remainingMs: number;
  openUntil: number | null;
}

export interface RecordFailureResult {
  tripped: boolean;
  consecutiveFailures: number;
  openUntil: number | null;
  cooldownMs: number;
}

export interface OpenCircuitSummary {
  modelKey: string;
  remainingMs: number;
  openUntil: number;
  consecutiveFailures: number;
  lastError?: string;
}

export function computeDecayedFailures(
  consecutiveFailures: number,
  failureThreshold: number,
  strategy: DecayStrategy,
): number {
  const maxActiveFailures = Math.max(0, failureThreshold - 1);
  switch (strategy) {
    case "reset":
      return 0;
    case "threshold-edge":
      return maxActiveFailures;
    case "half":
    default:
      return Math.min(Math.floor(consecutiveFailures / 2), maxActiveFailures);
  }
}

export class ModelCircuitBreaker {
  private readonly states = new Map<string, ModelCircuitState>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private getOrCreate(modelKey: string): ModelCircuitState {
    let state = this.states.get(modelKey);
    if (!state) {
      state = {
        modelKey,
        consecutiveFailures: 0,
        openUntil: null,
        totalFailures: 0,
        totalTrips: 0,
      };
      this.states.set(modelKey, state);
    }
    return state;
  }

  /**
   * Checks if a model is currently eligible for scheduling.
   * When cooldown expires (now >= openUntil), the model returns directly to the active
   * candidate pool without issuing any probe request, and consecutiveFailures is decayed
   * according to policy.decayStrategy.
   */
  checkAvailability(
    modelKey: string,
    policy: CircuitBreakerPolicy,
  ): AvailabilityResult {
    const state = this.states.get(modelKey);
    if (!state) {
      return {
        available: true,
        reenteredFromCooldown: false,
        consecutiveFailures: 0,
        remainingMs: 0,
        openUntil: null,
      };
    }

    if (state.openUntil !== null) {
      const currentTime = this.now();
      if (currentTime < state.openUntil) {
        return {
          available: false,
          reenteredFromCooldown: false,
          consecutiveFailures: state.consecutiveFailures,
          remainingMs: state.openUntil - currentTime,
          openUntil: state.openUntil,
        };
      }

      // Cooldown expired: return directly to active pool (no probe request)
      const previousFailures = state.consecutiveFailures;
      state.openUntil = null;
      state.consecutiveFailures = computeDecayedFailures(
        previousFailures,
        policy.failureThreshold,
        policy.decayStrategy,
      );

      return {
        available: true,
        reenteredFromCooldown: true,
        previousFailures,
        consecutiveFailures: state.consecutiveFailures,
        remainingMs: 0,
        openUntil: null,
      };
    }

    return {
      available: true,
      reenteredFromCooldown: false,
      consecutiveFailures: state.consecutiveFailures,
      remainingMs: 0,
      openUntil: null,
    };
  }

  recordSuccess(modelKey: string): void {
    const state = this.getOrCreate(modelKey);
    state.consecutiveFailures = 0;
    state.openUntil = null;
    state.lastSuccessAt = this.now();
  }

  recordFailure(
    modelKey: string,
    errorMessage: string,
    policy: CircuitBreakerPolicy,
  ): RecordFailureResult {
    const state = this.getOrCreate(modelKey);
    const currentTime = this.now();

    // Defensive: if recordFailure is invoked after cooldown already expired without checkAvailability
    if (state.openUntil !== null && currentTime >= state.openUntil) {
      state.openUntil = null;
      state.consecutiveFailures = computeDecayedFailures(
        state.consecutiveFailures,
        policy.failureThreshold,
        policy.decayStrategy,
      );
    }

    state.consecutiveFailures += 1;
    state.totalFailures += 1;
    state.lastFailureAt = currentTime;
    state.lastError = errorMessage;

    if (state.consecutiveFailures >= policy.failureThreshold) {
      state.openUntil = currentTime + policy.cooldownMs;
      state.totalTrips += 1;
      return {
        tripped: true,
        consecutiveFailures: state.consecutiveFailures,
        openUntil: state.openUntil,
        cooldownMs: policy.cooldownMs,
      };
    }

    return {
      tripped: false,
      consecutiveFailures: state.consecutiveFailures,
      openUntil: state.openUntil,
      cooldownMs: policy.cooldownMs,
    };
  }

  getOpenModels(atTime: number = this.now()): OpenCircuitSummary[] {
    const open: OpenCircuitSummary[] = [];
    for (const state of this.states.values()) {
      if (state.openUntil !== null && atTime < state.openUntil) {
        open.push({
          modelKey: state.modelKey,
          remainingMs: state.openUntil - atTime,
          openUntil: state.openUntil,
          consecutiveFailures: state.consecutiveFailures,
          lastError: state.lastError,
        });
      }
    }
    return open;
  }

  getOpenCount(atTime: number = this.now()): number {
    let count = 0;
    for (const state of this.states.values()) {
      if (state.openUntil !== null && atTime < state.openUntil) {
        count += 1;
      }
    }
    return count;
  }

  getNextExpiryMs(atTime: number = this.now()): number | null {
    let minRemaining: number | null = null;
    for (const state of this.states.values()) {
      if (state.openUntil !== null && atTime < state.openUntil) {
        const remaining = state.openUntil - atTime;
        if (minRemaining === null || remaining < minRemaining) {
          minRemaining = remaining;
        }
      }
    }
    return minRemaining;
  }

  getState(modelKey: string): Readonly<ModelCircuitState> | undefined {
    const state = this.states.get(modelKey);
    return state ? { ...state } : undefined;
  }

  reset(modelKey?: string): void {
    if (modelKey) {
      this.states.delete(modelKey);
    } else {
      this.states.clear();
    }
  }
}
